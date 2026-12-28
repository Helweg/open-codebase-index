import identityCatalogJson from "./identity-catalog.json";

export const IDENTITY_CATALOG = identityCatalogJson;

export const MCP_SERVER_CURRENT_NAME = IDENTITY_CATALOG.product.mcpServerName;
export const MCP_BINARY_CURRENT_NAME = IDENTITY_CATALOG.product.mcpBinary;
export const STABLE_NATIVE_BINARY_NAME = IDENTITY_CATALOG.native.binaryName;
