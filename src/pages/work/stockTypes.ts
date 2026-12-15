export interface StockFigures {
  used: number | null;
  model: string;
  source: string;
  status: string;
  deficit: number | null;
  version?: number;
  disputed: boolean;
  reserved: number | null;
  available: number | null;
  assignable: number | null;
  contracted: number | null;
  shortDemand: number | null;
  freshnessDays: number | null;
  pendingDemand: number | null;
  pendingReturn: number | null;
  lastVerifiedAt: string | null;
  namedUsers?: number | null;
  unknownUsers?: number | null;
  lastSyncAt?: string | null;
  nextSyncAt?: string | null;
  lastSyncError?: string | null;
  outstandingAssign?: number | null;
  outstandingRelease?: number | null;
}

export interface Product {
  id: string;
  sku: string;
  name: string;
  model: string;
  vendor: string;
  category: string;
  source: string;
  active: boolean;
  requestable: boolean;
  version: number;
  currency?: string | null;
  unitPrice?: number | null;
  renewalDate?: string | null;
  externalSkuId?: string | null;
  freshnessDays?: number | null;
  stock: StockFigures;
}
