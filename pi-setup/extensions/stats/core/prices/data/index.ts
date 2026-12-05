import type { VendorPrices } from "../types";
import { ANTHROPIC } from "./anthropic";
import { DEEPSEEK } from "./deepseek";
import { GOOGLE } from "./google";
import { OPENAI } from "./openai";
import { XAI } from "./xai";
import { ZAI } from "./zai";

/** Every vendor priced from its own pricing page. Models missing here fall back to the public catalogs. */
export const CURATED: readonly VendorPrices[] = [ANTHROPIC, GOOGLE, OPENAI, XAI, DEEPSEEK, ZAI];
