import crypto from "node:crypto";
import { ValidationError } from "@tresorium/core";

/**
 * Produces a deterministic, opaque 12-hex-char account tag (`acct_<hex>`) so
 * connector external IDs remain unique per broker account without ever embedding
 * raw broker account numbers/handles in exported trades or broker_events (C5).
 */
export function opaqueAccountTag(account: string): string {
  const hash = crypto
    .createHash("sha256")
    .update(`tresorium:broker-acct:v1:${account.trim()}`)
    .digest("hex")
    .slice(0, 12);
  return `acct_${hash}`;
}

/**
 * Parses a decimal string (e.g. "-1.50", "0.00000001", "1000") into exact bigint atoms
 * at the specified fixed decimal scale. Rejects JavaScript `number` floats and rejects
 * excess non-zero fractional digits instead of silently truncating (I7).
 */
export function parseDecimalToScaledBigInt(
  raw: string | null | undefined,
  targetScale: number,
  options: { readonly abs?: boolean; readonly required?: boolean } = {},
): bigint {
  if (raw === null || raw === undefined) {
    if (options.required) {
      throw new ValidationError("Required decimal value is missing", {
        code: "MISSING_DECIMAL",
      });
    }
    return 0n;
  }
  if (typeof raw !== "string") {
    throw new ValidationError(
      "Decimal value must be a string (JavaScript numbers/floats are forbidden)",
      { code: "FLOAT_FORBIDDEN" },
    );
  }
  const text = raw.trim();
  if (text.length === 0) {
    if (options.required) {
      throw new ValidationError("Required decimal value is empty", {
        code: "MISSING_DECIMAL",
      });
    }
    return 0n;
  }
  const match = /^([+-])?(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) {
    throw new ValidationError(`Invalid decimal value '${text}'`, {
      code: "INVALID_DECIMAL",
    });
  }
  const sign = match[1] === "-" ? -1n : 1n;
  const intPart = match[2] ?? "0";
  const fracPart = match[3] ?? "";

  let scaledFrac: string;
  if (fracPart.length <= targetScale) {
    scaledFrac = fracPart.padEnd(targetScale, "0");
  } else {
    const excess = fracPart.slice(targetScale);
    if (/[1-9]/.test(excess)) {
      throw new ValidationError(
        `Decimal value '${text}' exceeds target scale ${targetScale} without lossless representation`,
        { code: "DECIMAL_PRECISION_EXCEEDED" },
      );
    }
    scaledFrac = fracPart.slice(0, targetScale);
  }
  const combined = BigInt(`${intPart}${scaledFrac}`);
  if (options.abs) {
    return combined;
  }
  return sign * combined;
}

export function parseDecimalToAtoms(
  raw: string | null | undefined,
  scale = 8,
  options: { readonly abs?: boolean; readonly required?: boolean } = {},
): { readonly atoms: bigint; readonly scale: number } {
  return {
    atoms: parseDecimalToScaledBigInt(raw, scale, options),
    scale,
  };
}

/**
 * Multiplies two arbitrary-precision decimal strings using exact bigint arithmetic
 * and rounds half-even to `targetScale` (e.g. 2 for minor currency units) without
 * pre-truncating intermediate values (I8).
 */
export function multiplyDecimalsToScaledBigInt(
  aRaw: string | null | undefined,
  bRaw: string | null | undefined,
  targetScale: number,
): bigint {
  const parseExact = (raw: string | null | undefined): { n: bigint; s: number } => {
    if (typeof raw !== "string" || raw.trim().length === 0) {
      return { n: 0n, s: 0 };
    }
    const text = raw.trim();
    const m = /^([+-])?(\d+)(?:\.(\d+))?$/.exec(text);
    if (!m) {
      throw new ValidationError(`Invalid decimal value '${text}'`, {
        code: "INVALID_DECIMAL",
      });
    }
    const intPart = m[2] ?? "0";
    const fracPart = m[3] ?? "";
    return { n: BigInt(`${intPart}${fracPart}`), s: fracPart.length };
  };
  const a = parseExact(aRaw);
  const b = parseExact(bRaw);
  const prod = a.n * b.n;
  const totalScale = a.s + b.s;
  if (totalScale <= targetScale) {
    return prod * 10n ** BigInt(targetScale - totalScale);
  }
  const denom = 10n ** BigInt(totalScale - targetScale);
  const q = prod / denom;
  const r = prod % denom;
  const twiceR = r * 2n;
  if (twiceR > denom) return q + 1n;
  if (twiceR < denom) return q;
  return q % 2n === 0n ? q : q + 1n;
}
