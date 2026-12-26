import { describeDatabaseContract } from "../src/testing/database-contract.js";
import { createMemoryDatabase } from "../src/testing/memory-database.js";

describeDatabaseContract("memory", async () => createMemoryDatabase());
