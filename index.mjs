import { createCroliProviderHooks } from "./src/provider.mjs";

export const CroliBridgePlugin = async (input = {}, options = {}) =>
  createCroliProviderHooks(input, options);
