// Operação manual, sem banco, serviço ou agendamento. Configuração explícita obrigatória.
import { configuredCapture } from './capture-runtime.ts';

const [command, configPath, client, source, machine] = process.argv.slice(2);
if (!command || !configPath) {
  process.stdout.write(`${JSON.stringify({ configured: false, managed_bytes: null, disk_free_bytes: null, complete: false, reason: 'CAPTURE_NOT_CONFIGURED: informe comando e arquivo absoluto de configuração' })}\n`);
  process.exitCode = 2;
} else {
  try {
    const { storage } = configuredCapture(configPath);
    let result: unknown;
    if (command === 'health') result = storage.health();
    else if (command === 'verify') result = storage.verify();
    else if (command === 'cleanup') result = storage.cleanup(process.argv.includes('--apply'));
    else if (command === 'recover-lock') { storage.recoverInterruptedWriter(); result = { recovered: true }; }
    else if (command === 'collect' && (client === 'codex' || client === 'claude-code') && source && machine) result = storage.collect(client, { path: source, machine });
    else throw new Error('[CAPTURE_COMMAND] Use health, verify, cleanup [--apply], recover-lock ou collect <cliente> <fonte absoluta> <máquina>.');
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
