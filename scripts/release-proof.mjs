import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";

export function plannedCase(label, expectedOutcome = "passed") {
  return { label, expectedOutcome, outcome: "not-attempted" };
}

export async function exercise(row, check) {
  try {
    const result = await check();
    row.outcome = row.expectedOutcome;
    return result;
  } catch (error) {
    row.outcome = "failed";
    row.error = error.message;
    throw error;
  }
}

export function requireComplete(rows) {
  for (const row of rows) assert.equal(row.outcome, row.expectedOutcome, `Incomplete release proof: ${row.label}`);
}

export function finishReceipt(filename, report, scratch) {
  // Clean up even when the report already exists or cannot be written. If both
  // fail, preserve the exclusive write error rather than masking it with cleanup.
  try {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  } catch (error) {
    report.passed = false;
    report.cleanupError = error.message;
    throw error;
  } finally {
    writeFileSync(filename, JSON.stringify(report, null, 2), { flag: "wx", mode: 0o600 });
  }
}
