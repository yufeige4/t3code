import * as NodePath from "@effect/platform-node/NodePath";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as AsarSafeFileSystem from "./AsarSafeFileSystem.ts";

it.effect("keeps timed-out Windows reads charged to their volume until I/O settles", () =>
  Effect.gen(function* () {
    const release = yield* Deferred.make<void>();
    let reads = 0;
    const context = yield* Layer.build(
      AsarSafeFileSystem.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodePath.layerWin32,
            Layer.succeed(HostProcess.Platform, "win32"),
            FileSystem.layerNoop({
              readFile: (path) =>
                Effect.gen(function* () {
                  if (path.toLowerCase().startsWith("e:")) {
                    reads++;
                    yield* Deferred.await(release);
                  }
                  return new TextEncoder().encode("ok");
                }),
            }),
          ),
        ),
      ),
    );
    const fs = yield* FileSystem.FileSystem.pipe(Effect.provide(context));
    const blocked = yield* Effect.forEach(
      ["E:/a", "e:/b", "E:/c"],
      (path) => fs.readFileString(path).pipe(Effect.flip),
      { concurrency: "unbounded" },
    ).pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("11 seconds");
    for (const error of yield* Fiber.join(blocked)) assert.equal(error.reason._tag, "Busy");
    assert.equal(reads, 2);
    assert.equal(yield* fs.readFileString("C:/index.html"), "ok");
    yield* Deferred.succeed(release, undefined);
    assert.equal(yield* fs.readFileString("E:/next"), "ok");
    assert.equal(reads, 3);
  }),
);
