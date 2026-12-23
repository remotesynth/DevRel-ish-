import { databaseLeaseLock } from "./db-lease-lock";

export const privateGroupWriteLock = databaseLeaseLock("private-group-write:");
