import type { Route } from '../router.ts';
import { accountRoutes } from './account.ts';
import { authRoutes } from './auth.ts';
import { companyRoutes } from './company.ts';
import { requestRoutes } from './requests.ts';
import { stockRoutes } from './stock.ts';
import { workspaceRoutes } from './workspace.ts';

export const ROUTES: readonly Route[] = [
  ...authRoutes,
  ...accountRoutes,
  ...requestRoutes,
  ...stockRoutes,
  ...companyRoutes,
  ...workspaceRoutes,
];
