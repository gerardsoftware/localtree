import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";

import { OpenTunnelClient, OpenTunnelStorage } from "@opentunnel/client/effect";
import type { OpenTunnelRoutes } from "@opentunnel/client/effect";
import { Effect, Layer, Stream } from "effect";
import { expect, it, vi } from "vite-plus/test";

import { launch } from "@localtree/core/session/launch";
import type { Active } from "@localtree/core/session/launch";
import { Silent, Terminal } from "@localtree/support/ui";
import { writeExecutable } from "@tests/helpers";
import { createFixture } from "@tests/lifecycle/fixture";

it.each(["own", "unrelated", "early exit"])(
  "only exposes a running service's own listener (%s)",
  async (source) => {
    const { bin, env, root, store } = await createFixture({
      run: undefined,
      env: { FRONTEND: "${web.url}", FRONTEND_HOST: "${web.hostname}" },
      services: {
        web: {
          primary: true,
          build: "node build.cjs",
          run: "node web",
          env: {
            API: "${api.url}",
            API_HOST: "${api.hostname}",
            __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS: "custom.test",
          },
        },
        api: { run: "node api" },
        jobs: {
          proxy: false,
          run: "node -e \"require('fs').writeFileSync('worker-hosts', process.env.__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS ?? '');setInterval(()=>{},1000)\"",
        },
      },
    });
    vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
    vi.stubEnv("LOCALTREE_STATE_DIR", env.LOCALTREE_STATE_DIR);
    vi.stubEnv("PORTLESS", "1");
    vi.stubEnv("OPENTUNNEL_API", "http://127.0.0.1:1");
    vi.stubEnv("__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS", undefined);
    await writeFile(
      path.join(root, "build.cjs"),
      'require("fs").writeFileSync("build", JSON.stringify([process.env.API, process.env.API_HOST, process.env.__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS]))',
    );
    await writeExecutable(
      bin,
      "portless",
      `
    const fs = require("node:fs");
    const [action, name] = process.argv.slice(2);
    if (action === "--version") console.log("0.18.1");
    if (action === "get") console.log("https://" + name + ".localhost");
    if (action === "run") {
      const hostname = process.argv[process.argv.indexOf("--name")+1] + ".localhost";
      if (${source === "early exit"}) process.exit(0);
      const server = require("node:http").createServer((req,res) => {
        if (process.env.API) {
          server.close();
          setInterval(() => {}, 1000);
        }
        res.setHeader("Connection", "close");
        res.end(JSON.stringify([process.env.API || process.env.FRONTEND, process.env.__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS]));
      });
      server.listen(0, process.env.API ? "127.0.0.1" : "::1", () => {
        fs.writeFileSync(hostname, JSON.stringify({ hostname, pid:process.pid, port:server.address().port, url:"https://" + hostname }));
      });
    }
    if (action === "list") {
      const routes = fs.readdirSync(".").filter(f => f.endsWith(".localhost")).flatMap(f => {
        const text = fs.readFileSync(f,"utf8");
        return text ? [JSON.parse(text)] : [];
      });
      // An unrelated route with the same URL must never receive the web tunnel.
      const api = routes.find(r => r.hostname === "api.project.localhost");
      if (api) routes.unshift({ ...api, pid: ${process.pid}, hostname:"project.localhost", url:"https://project.localhost" });
      const web = routes.find(r => r.hostname === "project.localhost" && r.pid !== ${process.pid});
      if (web && api && ${source === "unrelated"}) web.port = api.port;
      console.log(JSON.stringify({routes}));
    }
  `,
    );

    const client = await Effect.runPromise(
      OpenTunnelClient.pipe(
        Effect.provide(OpenTunnelClient.layer({ storage: OpenTunnelStorage.memory() })),
      ),
    );
    const identity = {
      id: "test",
      hostname: "example.test",
      token: "secret",
      privateKey: "",
      certificate: "",
      chain: "",
      certificateExpiry: new Date(),
    };
    let attached: OpenTunnelRoutes = {};
    const close = vi.fn();
    const layer = vi.spyOn(OpenTunnelClient, "layer").mockReturnValue(
      Layer.succeed(OpenTunnelClient, {
        ...client,
        tunnel: {
          ...client.tunnel,
          ensure: () => Effect.succeed(identity),
          connect: ({ routes }) =>
            Effect.acquireRelease(
              Effect.sync(() => {
                attached = routes;
                return {
                  tunnel: identity,
                  events: Stream.empty,
                  closed: Effect.never,
                  close: Effect.void,
                  urls: Effect.never,
                  status: Effect.never,
                  setRoutes: () => Effect.never,
                };
              }),
              () =>
                Effect.sync(() => {
                  close();
                }),
            ),
        },
      }),
    );
    const controller = new AbortController();
    const ready = Promise.withResolvers<Active>();
    const session = Effect.runPromise(
      launch(root, {}, controller.signal, ready.resolve, undefined, { expose: true }).pipe(
        Effect.provideService(Terminal, Silent),
      ),
    );
    try {
      const startup = Promise.race([ready.promise, session]);
      if (source !== "own") {
        await expect(startup).rejects.toThrow(
          source === "unrelated" ? "Refusing to expose" : "before exposure",
        );
        expect(attached).toEqual({});
        return;
      }
      const active = await startup;
      assert.ok(typeof active !== "number" && active.publicUrls);
      const { web, api } = active.publicUrls;
      assert.ok(web && api && web !== api);
      const webHost = new URL(web).hostname;
      const apiHost = new URL(api).hostname;
      expect(active.env.FRONTEND).toBe(web);
      expect(active.env.FRONTEND_HOST).toBe(webHost);
      expect(JSON.parse(await readFile(path.join(root, "build"), "utf8"))).toEqual([
        api,
        apiHost,
        "custom.test",
      ]);
      const saved = await store.running();
      expect(saved.publicUrls).toEqual({ web, api });
      expect(saved.packages?.web?.env).toEqual({
        API: api,
        API_HOST: apiHost,
        __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS: "custom.test",
      });
      expect(saved.packages?.api?.env).toEqual({});
      expect(saved.services?.web).toBe("https://project.localhost");
      expect(JSON.stringify(saved)).not.toContain(identity.token);
      expect(Object.keys(attached)).toHaveLength(2);
      const visit = async (url: string) => {
        const [route] = new URL(url).hostname.split(".");
        assert.ok(route);
        const response = await fetch(`http://${attached[route]}`);
        return await response.text();
      };
      expect(JSON.parse(await visit(web))).toEqual([api, `custom.test,${webHost}`]);
      expect(JSON.parse(await visit(api))).toEqual([web, apiHost]);
      await expect.poll(() => readFile(path.join(root, "worker-hosts"), "utf8")).toBe("");
      // The wrapper stays alive while an unrelated app takes the web server's old port.
      const { port } = JSON.parse(await readFile(path.join(root, "project.localhost"), "utf8"));
      const received = vi.fn();
      await using replacement = createServer((request, response) => {
        received();
        response.end("private");
      });
      replacement.listen(port, "127.0.0.1");
      await once(replacement, "listening");
      await expect(visit(web)).rejects.toThrow();
      expect(received).not.toHaveBeenCalled();
      expect(close).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      layer.mockRestore();
      await Promise.allSettled([session]);
    }
    await session;
    expect(close).toHaveBeenCalledOnce();
    expect(await store.read()).toBeUndefined();
  },
  20_000,
);
