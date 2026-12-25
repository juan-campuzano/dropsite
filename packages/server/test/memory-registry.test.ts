import {
  createMemoryRegistry,
  describeRegistryContract,
} from "../src/testing/index.js";

describeRegistryContract("memory", async () => createMemoryRegistry());
