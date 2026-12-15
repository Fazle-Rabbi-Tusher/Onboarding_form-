import type { Route } from '../router.ts';
import { adminRoutes } from './admin.ts';
import { authRoutes } from './auth.ts';
import { requestRoutes } from './requests.ts';

export const ROUTES: readonly Route[] = [...authRoutes, ...requestRoutes, ...adminRoutes];
