import type { GameAdapter } from '@gsm/core';
import { GenericAdapter } from './generic/GenericAdapter.js';
import { MinecraftAdapter } from './minecraft/MinecraftAdapter.js';
import { PalworldAdapter } from './palworld/PalworldAdapter.js';

export * from './minecraft/mcPing.js';
export * from './minecraft/rconClient.js';
export * from './minecraft/playerFiles.js';
export * from './minecraft/MinecraftAdapter.js';
export * from './palworld/PalworldAdapter.js';
export * from './generic/GenericAdapter.js';

export function createDefaultAdapters(): GameAdapter[] {
  return [new MinecraftAdapter(), new PalworldAdapter(), new GenericAdapter()];
}
