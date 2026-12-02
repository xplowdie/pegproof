import http from 'node:http';

// Miniflare's loopback server is a plain http.createServer, and workerd pools connections to it.
// Node closes an idle keep-alive socket after about 5-6 s; when workerd reuses a socket Node has
// just closed, the pool's between-test storage reset fails with "Network connection lost". Servers
// created with no keep-alive window close every connection after its response, so nothing stale is
// ever reused. This runs in the main process before the pool creates any Miniflare instance.
export default function setup() {
  const create = http.createServer;
  (http as any).createServer = function (this: unknown, ...args: any[]) {
    const server = (create as any).apply(this, args) as http.Server;
    server.keepAliveTimeout = 0;
    return server;
  };
}
