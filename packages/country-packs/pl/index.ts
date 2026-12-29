import type { CountryPack } from "@tresorium/core";
import { hasPack, registerPack } from "../src/index.js";
import { PL_BANK_PARSERS } from "./banks.js";
import { plBondValuationEngine } from "./bonds.js";
import { PL_BROKER_PARSERS, registerPlBrokerParsers } from "./brokers.js";
import { plBusinessExtension } from "./business.js";
import { NbpTableAProvider } from "./fx.js";
import { PL_MACRO_DATA_PROVIDERS } from "./macro.js";
import { plOkiClassifier } from "./oki.js";
import { plPit38TaxEstimator } from "./pit38.js";
import { plRentalTaxCalculator } from "./rentalTax.js";
import { PL_RULE_PACKS } from "./rulePacks.js";
import { plVehicleMixedCostExtension } from "./vehicleTax.js";
import { PL_TAX_WRAPPERS } from "./wrappers.js";

export * from "./banks.js";
export * from "./bonds.js";
export * from "./brokers.js";
export * from "./business.js";
export * from "./fx.js";
export * from "./macro.js";
export * from "./oki.js";
export * from "./pit38.js";
export * from "./rentalTax.js";
export * from "./rulePacks.js";
export * from "./taxFx.js";
export * from "./vehicleTax.js";
export * from "./wrappers.js";

export const plCountryPack: CountryPack = Object.freeze({
  country: "pl",
  bankCsvParsers: [...PL_BANK_PARSERS],
  brokerParsers: [...PL_BROKER_PARSERS],
  taxWrappers: [...PL_TAX_WRAPPERS],
  bondValuationEngines: [plBondValuationEngine],
  fxProviders: [new NbpTableAProvider()],
  macroDataProviders: [...PL_MACRO_DATA_PROVIDERS],
  taxEstimators: [plPit38TaxEstimator],
  okiClassifier: plOkiClassifier,
  rentalTaxCalculator: plRentalTaxCalculator,
  businessExtensions: [plBusinessExtension, plVehicleMixedCostExtension],
  rulePacks: PL_RULE_PACKS,
});

/**
 * Registers the statically compiled Polish country pack (`"pl"`) in memory
 * if it is not already registered.
 */
export function registerPlCountryPack(): CountryPack {
  registerPlBrokerParsers();
  if (!hasPack(plCountryPack.country)) {
    registerPack(plCountryPack);
  }
  return plCountryPack;
}

// Auto-register the compiled PL country pack on module import.
registerPlCountryPack();
