import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import type { ServiceBundle } from '@main/services/types';
import {
  executeGradeflowAction,
  listGradeflowActions,
} from './gradeflowActions';

export interface CliBridgeDescriptor {
  port: number;
  token: string;
  pid: number;
  version: string;
  startedAt: string;
}

export class LocalCliBridge {
  private server: http.Server | null = null;
  private descriptorPath = '';
  private token = '';

  constructor(
    private readonly services: ServiceBundle,
    private readonly userDataDir: string,
    private readonly appVersion: string,
  ) {}

  async start(): Promise<CliBridgeDescriptor> {
    if (this.server) {
      throw new Error('LocalCliBridge already started');
    }
    this.token = randomBytes(32).toString('hex');
    this.descriptorPath = path.join(this.userDataDir, '.cli-bridge.json');

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });

    const address = server.address();
    if (!address || typeof address === 'string') {
      server.close();
      throw new Error('Failed to bind LocalCliBridge port');
    }
    this.server = server;

    const descriptor: CliBridgeDescriptor = {
      port: address.port,
      token: this.token,
      pid: process.pid,
      version: this.appVersion,
      startedAt: new Date().toISOString(),
    };
    await fs.mkdir(this.userDataDir, { recursive: true });
    await fs.writeFile(
      this.descriptorPath,
      JSON.stringify(descriptor, null, 2),
      'utf8',
    );
    return descriptor;
  }

  async stop(): Promise<void> {
    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    if (this.descriptorPath) {
      await fs.rm(this.descriptorPath, { force: true }).catch(() => undefined);
    }
  }

  private sendJson(
    res: http.ServerResponse,
    status: number,
    payload: unknown,
  ): void {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body, 'utf8'),
      'Cache-Control': 'no-store',
    });
    res.end(body);
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    // Reject cross-origin browser requests (CSRF / DNS rebinding protection)
    if (req.headers.origin) {
      this.sendJson(res, 403, {
        ok: false,
        error: { code: 'FORBIDDEN_ORIGIN', message: 'Browser origin not allowed' },
      });
      return;
    }

    const auth = String(req.headers.authorization ?? '');
    if (auth !== `Bearer ${this.token}`) {
      this.sendJson(res, 401, {
        ok: false,
        error: { code: 'UNAUTHORIZED', message: 'Invalid bridge token' },
      });
      return;
    }

    const urlPath = (req.url || '/').split('?')[0];
    if (req.method === 'GET' && urlPath === '/v1/health') {
      this.sendJson(res, 200, {
        ok: true,
        version: this.appVersion,
        pid: process.pid,
        actions: listGradeflowActions(),
      });
      return;
    }

    if (req.method === 'POST' && urlPath === '/v1/action') {
      try {
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of req) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.length;
          if (total > 8 * 1024 * 1024) {
            this.sendJson(res, 413, {
              ok: false,
              error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body too large' },
            });
            return;
          }
          chunks.push(buf);
        }
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
          action?: string;
          args?: Record<string, unknown>;
          allowDestructive?: boolean;
          defaultProjectId?: string;
        };
        const actionName = String(parsed.action ?? '').trim();
        if (!actionName) {
          this.sendJson(res, 400, {
            ok: false,
            error: { code: 'BAD_REQUEST', message: 'Missing action name' },
          });
          return;
        }
        const result = await executeGradeflowAction(
          this.services,
          actionName,
          parsed.args ?? {},
          {
            allowDestructive: Boolean(parsed.allowDestructive),
            defaultProjectId: parsed.defaultProjectId,
          },
        );
        const status = result.ok
          ? 200
          : result.error?.code === 'APPROVAL_REQUIRED'
            ? 409
            : 400;
        this.sendJson(res, status, result);
      } catch (err) {
        this.sendJson(res, 500, {
          ok: false,
          error: {
            code: 'INTERNAL_ERROR',
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
      return;
    }

    this.sendJson(res, 404, {
      ok: false,
      error: { code: 'NOT_FOUND', message: `Unknown route ${urlPath}` },
    });
  }
}
