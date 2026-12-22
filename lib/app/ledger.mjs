// This Clearsky's run ledger (lib/ledger.mjs), next to its settings: ~/.config/clearsky/runs.db.
import { join, dirname } from 'node:path';
import { Ledger } from '../ledger.mjs';
import { userEnvFile } from './config.mjs';

let ledger = null;
export const ledgerFile = () => join(dirname(userEnvFile), 'runs.db');
export function runs() { return (ledger ||= new Ledger(ledgerFile())); }
