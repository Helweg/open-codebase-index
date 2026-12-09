import { writeSync } from "node:fs";

import { Database } from "../../src/native/database.js";

interface PublicationInterruption {
  shouldInterruptBeforeCommit: () => boolean;
  isPublicationCommit: () => boolean;
  shouldInterruptAtParserProof: (committed: boolean) => boolean;
  receipt: (database: Database, committed: boolean, key?: string) => object;
}

// Install only in the disposable child; an interrupted run never restores the prototype.
export function installPublicationInterruption(options: PublicationInterruption): void {
  let committed = false;

  function interrupt(database: Database, key?: string): never {
    writeSync(1, `${JSON.stringify(options.receipt(database, committed, key))}\n`);
    process.kill(process.pid, "SIGKILL");
    throw new Error("Crash injection returned from SIGKILL");
  }

  const commit = Database.prototype.commitWriteTransaction;
  Database.prototype.commitWriteTransaction = function (this: Database): void {
    if (options.shouldInterruptBeforeCommit()) interrupt(this);
    commit.call(this);
    if (options.isPublicationCommit()) committed = true;
  };

  const setMetadata = Database.prototype.setMetadata;
  Database.prototype.setMetadata = function (this: Database, key: string, value: string): void {
    if (options.shouldInterruptAtParserProof(committed) && key.startsWith("index.parser.javascriptVersion.")) {
      interrupt(this, key);
    }
    return setMetadata.call(this, key, value);
  };
}
