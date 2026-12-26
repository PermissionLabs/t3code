import * as NodeSqlite from "node:sqlite";
import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "the sidebar opens settled subagents omitted from the initial list",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("sidebar-delegated-history");
    const parent = await t3.thread({ project, title: "Orchestrator", messages: ["Plan the work"] });
    const child = await t3.thread({
      project,
      title: "Finished worker",
      messages: ["Review the work"],
    });
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl);
        yield* client["orchestration.dispatchCommand"]({
          type: "thread.settle",
          commandId: CommandId.make(`scenario:settle:${child.threadId}`),
          threadId: ThreadId.make(child.threadId),
        });
      }).pipe(Effect.scoped),
    );

    const databasePath = await runPromise(
      Effect.map(Path.Path, (path) => path.join(T3_HOME, "userdata", "statev2.sqlite")),
    );
    {
      // Seed the persisted lineage before the first client snapshot.
      using db = new NodeSqlite.DatabaseSync(databasePath);
      db.prepare(`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json,
        '$.lineage.parentThreadId', ?,
        '$.lineage.rootThreadId', ?,
        '$.lineage.relationshipToParent', 'subagent')
      WHERE thread_id = ?
    `).run(parent.threadId, parent.threadId, child.threadId);
    }

    await t3.open(parent);
    const toggle = screen.getByTestId("delegated-thread-toggle");
    const worker = screen.getByRole("button", /Finished worker.*Settled/);
    try {
      await expect(toggle).toBeVisible();
      await expect(worker).toHaveCount(0);
      await toggle.tap();
      await expect(worker).toBeVisible();
    } finally {
      await app.screenshot("sidebar-settled-subagents");
    }
  },
);
