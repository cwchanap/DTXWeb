import type { D1Database, KVNamespace, R2Bucket } from '@cloudflare/workers-types';
import type DataLoader from 'dataloader';
import { workerLogger, type WorkerLogger } from './lib/workerLogger';
import type { ChartObjectRow, SimfileObjectRow } from './db/queries';
import {
	createSimfileChartLoader,
	createSimfileContentExistenceLoader,
	createSimfileInventoryLoader
} from './services/inventoryLoaders';
import { resolveAuthSession, type ApiAuthSession, type ApiAuthUser } from './auth/session';
import type { Env } from './env';

export type OwnerCacheEntry = {
	userId: string | null;
	isPublished: boolean;
};

export type Ctx = {
	user: ApiAuthUser | null;
	session: ApiAuthSession['session'] | null;
	env: Env;
	db: D1Database;
	r2: R2Bucket;
	kv: KVNamespace;
	request: Request;
	logger: WorkerLogger;
	ownerByIdCache: Map<string, OwnerCacheEntry | null>;
	inventoryLoader: DataLoader<number, SimfileObjectRow[]>;
	inventoryExistenceLoader: DataLoader<number, boolean>;
	chartLoader: DataLoader<number, Map<number, ChartObjectRow>>;
};

export const createContext = async (request: Request, env: Env): Promise<Ctx> => {
	const auth = await resolveAuthSession(request, env);
	return {
		user: auth?.user ?? null,
		session: auth?.session ?? null,
		env,
		db: env.DB,
		r2: env.DTXFILE_BUCKET,
		kv: env.RATE_LIMIT_API,
		request,
		logger: workerLogger,
		ownerByIdCache: new Map(),
		inventoryLoader: createSimfileInventoryLoader(env.DB),
		inventoryExistenceLoader: createSimfileContentExistenceLoader(env.DB),
		chartLoader: createSimfileChartLoader(env.DB)
	};
};
