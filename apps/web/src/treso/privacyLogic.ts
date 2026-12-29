export type TresoPoseName =
  | "calm"
  | "wave"
  | "happy"
  | "thinking"
  | "pointing"
  | "in-shell";

/**
 * Pure helper: Privacy Mode ("Ukryj kwoty") always folds Treso into the protective "in-shell" pose.
 */
export function resolveTresoPose(
  basePose: TresoPoseName,
  privacyMasked: boolean,
): TresoPoseName {
  return privacyMasked ? "in-shell" : basePose;
}
