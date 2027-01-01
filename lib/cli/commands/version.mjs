import { pluginVersion } from '../../core/setup/deps.mjs';
import { out } from '../shared/io.mjs';

export const run = async () => out({ version: pluginVersion(), node: process.version });
