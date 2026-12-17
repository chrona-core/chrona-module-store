import { createRoot } from '../../chrona-module-web/node_modules/react-dom/client';
import { ModuleHostProvider, type ModuleHost } from '../../chrona-module-web/src/module-host';
import { ConfirmationProvider } from '../../chrona-module-web/src/overlays';
import { mountSystem } from '../../chrona-module-web/src/system-test-mount';
import { KernelUpdate } from '../src/KernelUpdate';

const current = { version: '1.0.0', digest: 'a'.repeat(64), commit: '12345678', modified: false };
const candidate = { ...current, digest: 'b'.repeat(64), commit: '98765432', size: 1024, notes: 'Test release' };
const preferences = { source: 'http://nikki:8080/', autoCheck: true, autoDownload: false, autoInstall: false };
const state = { current, candidate, preferences, phase: 'available', received: 0 };
const host = { async call(tool: string, args: { action: string; digest?: string }) {
  if (tool !== 'kernel-update') throw new Error(tool);
  if (args.action === 'apply') {
    if (args.digest !== candidate.digest) throw new Error('Wrong digest');
    state.phase = 'waiting';
  }
  if (args.action === 'cancel') state.phase = 'ready';
  return { ...state, ...(state.phase === 'waiting' && { waitingFor: 'http' }) };
} } as unknown as ModuleHost;
createRoot(document.getElementById('store')!).render(<ModuleHostProvider value={host}><ConfirmationProvider><KernelUpdate /></ConfirmationProvider></ModuleHostProvider>);
mountSystem(document.getElementById('settings')!, { name: 'settings' }, {
  async web(path, options) {
    if (path === '/kernel-update') {
      if (options?.body) document.body.dataset.saved = JSON.stringify(options.body);
      return state;
    }
    if (path === '/settings') return { settings: { timezone: 'UTC' } };
    return [];
  }, tool: async () => { throw new Error('Unexpected tool'); },
}, () => {});
