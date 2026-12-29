import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { ConfigManager } from './config/config.js';
import { CatalogManager } from './catalog/modelsdev.js';
import { GatewayDatabase } from './storage/database.js';
import { QuotaService } from './quota/quota.js';
import { GatewayService, type InferenceRouteOptions } from './gateway.js';
import { buildRouter, type RouterState } from './providers/router.js';
import { registerAdminRoutes } from './admin/routes.js';
import { AdminAuth } from './admin/auth.js';
import { ClientKeyStore } from './admin/clientKeys.js';
import { errorEnvelope, errorTypeFor, redactSecrets, type ErrorProtocol } from './protocols/errors.js';
import { TranslationError } from './protocols/ir.js';
import type { ClientProtocol, ParsedConfig } from './types.js';

const VERSION = '0.1.0';

export interface RuntimeOptions {
  configPath?: string;
  configManager?: ConfigManager;
  catalog?: CatalogManager;
  fetchImpl?: typeof fetch;
  logger?: boolean | Record<string, unknown>;
  startCatalog?: boolean;
  watchConfig?: boolean;
  random?: () => number;
  publicDir?: string;
}

export interface GatewayRuntime {
  app: FastifyInstance;
  configManager: ConfigManager;
  catalog: CatalogManager;
  db: GatewayDatabase;
  quota: QuotaService;
  gateway: GatewayService;
  adminAuth: AdminAuth;
  clientKeys: ClientKeyStore;
  getRouter: () => RouterState;
  close: () => Promise<void>;
}

function clientFamily(protocol: ClientProtocol): ErrorProtocol {
  return protocol === 'anthropic' ? 'anthropic' : 'openai';
}

function detectModelProtocol(request: FastifyRequest, forced?: 'openai' | 'anthropic'): 'openai' | 'anthropic' {
  if (forced) return forced;
  const query = request.query as Record<string, unknown> | undefined;
  if (query?.format === 'anthropic') return 'anthropic';
  if (query?.format === 'openai') return 'openai';
  const headerKey = request.headers['x-api-key'];
  const version = request.headers['anthropic-version'];
  if (typeof headerKey === 'string' && headerKey.trim() !== '') return 'anthropic';
  if (typeof version === 'string' && version.trim() !== '') return 'anthropic';
  return 'openai';
}

function protocolForPath(url: string): ErrorProtocol {
  const pathOnly = url.split('?')[0] ?? url;
  if (pathOnly.includes('/messages') || pathOnly.startsWith('/anthropic')) return 'anthropic';
  return 'openai';
}

function extractGatewayKey(request: FastifyRequest): string | null {
  const raw = request.headers['x-api-key'];
  if (typeof raw === 'string' && raw.trim() !== '') return raw.trim();
  const authorization = request.headers.authorization;
  if (typeof authorization === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
    if (match?.[1]) return match[1].trim();
  }
  return null;
}

function constantTimeMatch(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left[i]! ^ right[i]!;
  return diff === 0;
}

export async function createRuntime(options: RuntimeOptions = {}): Promise<GatewayRuntime> {
  const configManager = options.configManager ?? await ConfigManager.load(options.configPath ?? process.env.CONFIG_FILE ?? 'config.yaml');
  const initialConfig = configManager.getConfig();
  const settings = initialConfig.settings;
  const fetchImpl = options.fetchImpl ?? fetch;
  const rawGateway = initialConfig.raw && typeof initialConfig.raw === 'object'
    ? initialConfig.raw.gateway as Record<string, unknown> | undefined
    : undefined;
  const rawRefreshMinutes = Number(rawGateway?.catalog_refresh_interval_minutes ?? 15);
  const catalogRefreshIntervalMinutes = Number.isFinite(rawRefreshMinutes) && rawRefreshMinutes > 0 ? rawRefreshMinutes : 15;
  const catalog = options.catalog ?? new CatalogManager(
    settings.dataDir,
    settings.catalog,
    fetchImpl,
    catalogRefreshIntervalMinutes,
  );
  if (!options.catalog && options.startCatalog !== false) await catalog.init();
  const db = new GatewayDatabase(path.join(settings.dataDir, 'gateway.sqlite'));
  try {
    db.reclassifyLegacyClientIdentities();
  } catch {
    // A backfill failure must never prevent the gateway from starting; new
    // requests are classified with the current rules in any case.
  }
  const adminAuth = new AdminAuth(settings.dataDir);
  await adminAuth.init();
  const clientKeys = new ClientKeyStore(settings.dataDir);
  await clientKeys.init();
  let router: RouterState = buildRouter(initialConfig, catalog.getSnapshot());
  const getRouter = (): RouterState => router;
  const quota = new QuotaService(getRouter, db, settings.quotaTtlMs, fetchImpl);
  const gateway = new GatewayService({ configManager, catalog, db, getRouter, fetchImpl, ...(options.random ? { random: options.random } : {}) });

  const rebuild = (): void => {
    try {
      router = buildRouter(configManager.getConfig(), catalog.getSnapshot());
    } catch (error) {
      configManager.emit('rebuild-error', error);
    }
  };
  const onCatalogUpdated = (): void => rebuild();
  catalog.on('updated', onCatalogUpdated);
  const onConfigReloaded = (next: ParsedConfig, previous: ParsedConfig['settings']): void => {
    if (next.settings.dataDir !== previous.dataDir || next.settings.port !== previous.port || next.settings.host !== previous.host) {
      configManager.emit('restart-required', { port: next.settings.port, host: next.settings.host, dataDir: next.settings.dataDir });
    }
    gateway.clearCooldowns();
    quota.invalidate();
    quota.setTtl(next.settings.quotaTtlMs);
    const sameCatalog = next.settings.catalog.useV2 === previous.catalog.useV2
      && next.settings.catalog.includeProviders.join(',') === previous.catalog.includeProviders.join(',')
      && (next.settings.catalog.url ?? '') === (previous.catalog.url ?? '');
    if (sameCatalog) {
      rebuild();
      if (next.settings.catalog.ttlMs !== previous.catalog.ttlMs || next.settings.catalog.ttlHours !== previous.catalog.ttlHours) {
        catalog.reconfigure(next.settings.catalog).catch(() => undefined);
      }
    } else {
      catalog.reconfigure(next.settings.catalog).then(rebuild).catch(() => rebuild());
    }
  };
  configManager.on('reloaded', onConfigReloaded);
  if (options.watchConfig !== false && !options.configManager) configManager.watch();

  const app = Fastify({
    logger: options.logger ?? (process.env.LOG_LEVEL ? { level: process.env.LOG_LEVEL } : false),
    bodyLimit: 64 * 1024 * 1024,
  });

  const sendAuthError = (reply: FastifyReply, family: ErrorProtocol): void => {
    const error = { status: 401, type: errorTypeFor(family, 401, 'authentication_error'), code: 'invalid_gateway_key', message: 'Invalid or missing gateway API key' };
    reply.header('x-request-id', `req_${crypto.randomUUID()}`);
    if (family === 'openai') reply.header('WWW-Authenticate', 'Bearer realm="ai-provider-gateway"');
    reply.code(401).type('application/json').send(errorEnvelope(family, error));
  };
  const requireClient = (familyResolver: (request: FastifyRequest) => ErrorProtocol) => async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const key = extractGatewayKey(request);
    const keys = clientKeys.effectiveKeys(configManager.getConfig().settings.clientKeys);
    if (key && keys.some((expected) => constantTimeMatch(key, expected))) return;
    sendAuthError(reply, familyResolver(request));
    return reply;
  };
  const protocolFamilyForInference = (protocol: ClientProtocol) => (): ErrorProtocol => clientFamily(protocol);

  const handle = (protocol: ClientProtocol, surface: InferenceRouteOptions['surface']) =>
    async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
      const params = request.params as { providerId?: string } | undefined;
      await gateway.handleInference(request, reply, {
        clientProtocol: protocol,
        surface,
        ...(surface === 'provider' && params?.providerId ? { pinnedProvider: params.providerId } : {}),
      });
    };

  app.get('/v1/models', { preHandler: requireClient((request) => detectModelProtocol(request)) }, async (request) => {
    return getRouter().listModels(detectModelProtocol(request));
  });
  app.get('/openai/v1/models', { preHandler: requireClient(() => 'openai') }, async () => getRouter().listModels('openai'));
  app.get('/anthropic/v1/models', { preHandler: requireClient(() => 'anthropic') }, async () => getRouter().listModels('anthropic'));
  app.post('/v1/chat/completions', { preHandler: requireClient(protocolFamilyForInference('openai-chat')) }, handle('openai-chat', 'gateway'));
  app.post('/v1/responses', { preHandler: requireClient(protocolFamilyForInference('openai-responses')) }, handle('openai-responses', 'gateway'));
  app.post('/v1/messages', { preHandler: requireClient(protocolFamilyForInference('anthropic')) }, handle('anthropic', 'gateway'));

  // One dedicated API surface per configured provider. Requests are pinned to
  // that provider; incoming client protocol is still translated when needed.
  app.get('/p/:providerId/v1/models', { preHandler: requireClient((request) => detectModelProtocol(request)) }, async (request) => {
    const providerId = String((request.params as { providerId?: string }).providerId ?? '');
    return getRouter().listModels(detectModelProtocol(request), providerId);
  });
  app.get('/p/:providerId/openai/v1/models', { preHandler: requireClient(() => 'openai') }, async (request) => {
    const providerId = String((request.params as { providerId?: string }).providerId ?? '');
    return getRouter().listModels('openai', providerId);
  });
  app.get('/p/:providerId/anthropic/v1/models', { preHandler: requireClient(() => 'anthropic') }, async (request) => {
    const providerId = String((request.params as { providerId?: string }).providerId ?? '');
    return getRouter().listModels('anthropic', providerId);
  });
  app.post('/p/:providerId/v1/chat/completions', { preHandler: requireClient(protocolFamilyForInference('openai-chat')) }, handle('openai-chat', 'provider'));
  app.post('/p/:providerId/v1/responses', { preHandler: requireClient(protocolFamilyForInference('openai-responses')) }, handle('openai-responses', 'provider'));
  app.post('/p/:providerId/v1/messages', { preHandler: requireClient(protocolFamilyForInference('anthropic')) }, handle('anthropic', 'provider'));

  app.get('/healthz', async () => ({ ok: true, time: new Date().toISOString() }));

  registerAdminRoutes(app, {
    configManager,
    catalog,
    db,
    quota,
    gateway,
    adminAuth,
    clientKeys,
    getRouter,
    startedAt: Date.now(),
    version: VERSION,
  });

  const publicDir = options.publicDir ?? path.resolve(process.cwd(), 'dist-admin');
  const assets: Record<string, { file: string; type: string }> = {
    '/admin': { file: 'index.html', type: 'text/html; charset=utf-8' },
    '/admin/': { file: 'index.html', type: 'text/html; charset=utf-8' },
    '/admin/assets/app.css': { file: 'assets/app.css', type: 'text/css; charset=utf-8' },
    '/admin/assets/app.js': { file: 'assets/app.js', type: 'text/javascript; charset=utf-8' },
    '/admin/assets/icon.svg': { file: 'icon.svg', type: 'image/svg+xml' },
  };
  app.get('/', async (_request, reply) => reply.redirect('/admin'));
  for (const [route, asset] of Object.entries(assets)) {
    app.get(route, async (_request, reply) => {
      try {
        const content = await fs.promises.readFile(path.join(publicDir, asset.file));
        reply.header('Cache-Control', 'no-store').type(asset.type).send(content);
      } catch {
        reply.code(404).type('text/plain').send('Admin assets are not installed');
      }
    });
  }

  app.setErrorHandler((error: unknown, request, reply) => {
    const maybe = error as { statusCode?: number; code?: string; message?: string };
    const status = typeof maybe?.statusCode === 'number' && maybe.statusCode >= 400 && maybe.statusCode <= 599 ? maybe.statusCode : 500;
    const rawMessage = status >= 500 ? 'Internal server error' : (maybe?.message ?? 'Request failed');
    const message = redactSecrets(rawMessage);
    if (request.url.startsWith('/admin/api/')) {
      reply.code(status).type('application/json').send({ error: { message, type: status >= 500 ? 'server_error' : 'invalid_request_error', code: maybe?.code ?? 'admin_error', param: null } });
      return;
    }
    const family = protocolForPath(request.url);
    const normalized = {
      status,
      type: errorTypeFor(family, status, maybe?.code === 'FST_ERR_CTP_INVALID_JSON_BODY' ? 'invalid_request_error' : undefined),
      code: maybe?.code === 'FST_ERR_CTP_INVALID_JSON_BODY' ? 'invalid_json' : (maybe?.code ?? (status === 413 ? 'request_too_large' : 'request_failed')),
      message: maybe?.code === 'FST_ERR_CTP_INVALID_JSON_BODY' ? 'Request body is not valid JSON' : message,
    };
    reply.code(status).type('application/json').send(errorEnvelope(family, normalized));
  });
  app.setNotFoundHandler((request, reply) => {
    if (request.url.startsWith('/admin/api/')) {
      reply.code(404).type('application/json').send({ error: { message: 'Admin API route not found', type: 'invalid_request_error', code: 'route_not_found', param: null } });
      return;
    }
    const family = protocolForPath(request.url);
    reply.code(404).type('application/json').send(errorEnvelope(family, {
      status: 404, type: errorTypeFor(family, 404), code: 'route_not_found', message: `Route ${request.method} ${request.url.split('?')[0]} is not available on this gateway`,
    }));
  });

  const close = async (): Promise<void> => {
    configManager.stop();
    catalog.stop();
    catalog.off('updated', onCatalogUpdated);
    configManager.off('reloaded', onConfigReloaded);
    try {
      await app.close();
    } finally {
      try {
        db.close();
      } catch {
        // already closed
      }
    }
  };
  return { app, configManager, catalog, db, quota, gateway, adminAuth, clientKeys, getRouter, close };
}

export { VERSION, clientFamily, protocolForPath };
