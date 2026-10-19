/**
 * Keep the fake platform listening for every worker-integration file.
 *
 * The booking precheck treats a refused connection as an unreadable
 * calendar and holds the outreach message. Files that never script a
 * precheck still send SMS, email, and owner notices, so they need the
 * default booked:false answer. startFakeApp is a process-wide singleton:
 * a file that also starts one in beforeAll gets this same server.
 */
import { afterAll, beforeAll } from "vitest";
import { startFakeApp, type FakeApp } from "./fake-app";

let app: FakeApp | undefined;

beforeAll(async () => {
  app = await startFakeApp();
});

afterAll(async () => {
  await app?.close();
});
