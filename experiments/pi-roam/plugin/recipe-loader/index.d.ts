export type LoadedRecipe = {
  agent: any;
  tools: any[];
  /** Extensions and tools this trial cannot run. */
  skipped: string[];
  skills: string[];
  steps: any;
};
export function loadRecipe(folder: string): Promise<LoadedRecipe>;
export function advance(at: any, skill: string, steps: any): any;
export function stepState(at: any, steps: any): any;
export function wholeSkillRead(input: any, steps: any): string | undefined;
export function elapsed(ms: number): string;
export function usageParts(usage: { input_tokens: number; output_tokens: number; cost_usd: number }): string[];
