import type { GameAdapter } from '@gsm/core';
import { GenericAdapter } from './generic/GenericAdapter.js';
import { MinecraftAdapter } from './minecraft/MinecraftAdapter.js';
import { PalworldAdapter } from './palworld/PalworldAdapter.js';
import {
  FactorioAdapter,
  SatisfactoryAdapter,
  SevenDaysAdapter,
  TerrariaAdapter,
  ValheimAdapter,
} from './steam/SteamGameAdapters.js';

export * from './minecraft/mcPing.js';
export * from './minecraft/rconClient.js';
export * from './minecraft/playerFiles.js';
export * from './minecraft/MinecraftAdapter.js';
export * from './palworld/PalworldAdapter.js';
export * from './generic/GenericAdapter.js';
export * from './steam/SteamGameAdapters.js';
export * from './lan/LanDiscoveryService.js';

export function createDefaultAdapters(): GameAdapter[] {
  return [
    new MinecraftAdapter(),
    new PalworldAdapter(),
    new TerrariaAdapter(),
    new ValheimAdapter(),
    new SatisfactoryAdapter(),
    new SevenDaysAdapter(),
    new FactorioAdapter(),
    new GenericAdapter(),
  ];
}
