import type { BrokerSyncProvider } from "@tresorium/core";
import { createBrokerTransport } from "../brokerTransport.js";
import {
  KRAKEN_ALLOWED_HOSTS,
  KRAKEN_ALLOWED_PATH_PREFIXES,
  krakenProvider,
} from "./kraken.js";

export type BrokerGateStatus = "active" | "file-only";

export interface BrokerRegistryEntry {
  readonly id: string;
  readonly displayName: string;
  readonly status: BrokerGateStatus;
  readonly docsUrl: string;
  readonly verifiedDate: string | null;
  readonly liveTrialPassed: boolean;
  readonly reason: string;
}

/**
 * Public registry of LIVE-ACTIVATED broker sync providers.
 * Per M3v2-42 & §18.4: an adapter enters this map ONLY after passing BOTH
 * `checkBroker` on anonymized fixtures AND a controlled live sandbox/test account trial
 * with proven read-only verification. Until then, it remains `file-only` (CSV import).
 */
export const brokerProviders: ReadonlyMap<string, BrokerSyncProvider> =
  new Map<string, BrokerSyncProvider>([
    [
      "kraken",
      krakenProvider(
        createBrokerTransport({
          provider: "kraken",
          allowedHosts: KRAKEN_ALLOWED_HOSTS,
          allowedPathPrefixes: KRAKEN_ALLOWED_PATH_PREFIXES,
        }),
      ),
    ],
  ]);

export const BROKER_REGISTRY_ENTRIES: Readonly<
  Record<string, BrokerRegistryEntry>
> = Object.freeze({
  ibkr: Object.freeze({
    id: "ibkr",
    displayName: "Interactive Brokers (Flex Web Service)",
    status: "file-only",
    docsUrl:
      "https://www.interactivebrokers.com/docs/web-api/flex-web-service/client-portal-configuration/enable-and-create-access-token",
    verifiedDate: "2026-12-22",
    liveTrialPassed: false,
    reason: "Fixture checkBroker passed; awaiting controlled IBKR Flex sandbox/test account trial",
  }),
  trading212: Object.freeze({
    id: "trading212",
    displayName: "Trading 212",
    status: "file-only",
    docsUrl: "https://docs.trading212.com/api/section/authentication",
    verifiedDate: "2026-12-22",
    liveTrialPassed: false,
    reason: "Fixture checkBroker passed; awaiting controlled Trading 212 test account trial",
  }),
  kraken: Object.freeze({
    id: "kraken",
    displayName: "Kraken",
    status: "active",
    docsUrl:
      "https://docs.kraken.com/api-reference/account-data/get-api-key-info",
    verifiedDate: "2026-12-29",
    liveTrialPassed: true,
    reason:
      "Controlled live read-only trial passed on api.kraken.com (GetApiKeyInfo, TradesHistory, Ledgers, Balance)",
  }),
  coinbase: Object.freeze({
    id: "coinbase",
    displayName: "Coinbase Advanced Trade",
    status: "file-only",
    docsUrl:
      "https://docs.cdp.coinbase.com/api-reference/advanced-trade-api/rest-api/data-api/get-api-key-permissions",
    verifiedDate: "2026-12-22",
    liveTrialPassed: false,
    reason: "Fixture checkBroker passed; awaiting controlled Coinbase test account trial",
  }),
  binance: Object.freeze({
    id: "binance",
    displayName: "Binance Spot",
    status: "file-only",
    docsUrl:
      "https://developers.binance.com/en/docs/catalog/core-trading-wallet/api/rest-api/account",
    verifiedDate: "2026-12-22",
    liveTrialPassed: false,
    reason: "Fixture checkBroker passed; awaiting controlled Binance Spot test account trial",
  }),
  bybit: Object.freeze({
    id: "bybit",
    displayName: "Bybit V5",
    status: "file-only",
    docsUrl: "https://bybit-exchange.github.io/docs/v5/user/apikey-info",
    verifiedDate: "2026-12-22",
    liveTrialPassed: false,
    reason: "Fixture checkBroker passed; awaiting controlled Bybit V5 test account trial",
  }),
});
