import { createRoot } from '../../chrona-module-web/node_modules/react-dom/client';
import { ModuleHostProvider, type ModuleHost } from '../../chrona-module-web/src/module-host';
import { ConfirmationProvider } from '../../chrona-module-web/src/overlays';
import { mountSystem } from '../../chrona-module-web/src/system-test-mount';
import AppStore from '../src/App';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const current = { version: '1.0.0', digest: 'a'.repeat(64), commit: '12345678', modified: false };
const candidate = { ...current, digest: 'b'.repeat(64), commit: '98765432', size: 1024, notes: 'Test release' };
const preferences = { source: 'http://nikki:8080/', autoCheck: true, autoDownload: false, autoInstall: false };
const state = { current, candidate, preferences, phase: 'available', received: 0 };
const items = ['chat', 'web', 'blocked', 'pending', 'broken', 'later'].map((name, i) => ({
  name, title: name, description: name, category: 'Core', status: 'installed', activeHash: name, removableModuleId: name,
  installed: { id: name, hash: name }, missing: [], latestCommit: String(i).repeat(40), updateOrder: i === 0 ? 1 : i === 1 ? 0 : i,
  update: name === 'blocked' ? 'unavailable' : 'available', approvalId: name === 'pending' ? 'previous' : undefined,
  updateError: name === 'blocked' ? 'Requires provider' : undefined,
  submission: name==='pending'?{state:'pending_approval',reviewReason:'Management entry not isolated'}:undefined,
}));
const requests: string[] = [];
const host = { props: {}, async call(tool: string, args: { action: string; digest?: string; name: string; commit: string }) {
  if (tool === 'catalog') return { items };
  if (tool === 'check-update') {
    if (args.name === 'broken') throw Error('unreachable');
    return {};
  }
  if (tool === 'update') {
    requests.push(args.name + ':' + args.commit);
    document.body.dataset.requests = requests.join(',');
    return { item: { name: args.name, submission: { commit: args.commit, state: 'pending_approval' },
      ...(args.name === 'chat' ? { update: 'unconfirmed' } : { approvalId: 'new' }) } };
  }
  if (tool !== 'kernel-update') throw new Error(tool);
  if (args.action === 'apply') {
    if (args.digest !== candidate.digest) throw new Error('Wrong digest');
    state.phase = 'waiting';
  }
  if (args.action === 'cancel') state.phase = 'ready';
  return { ...state, ...(state.phase === 'waiting' && { waitingFor: 'http' }) };
} } as unknown as ModuleHost;
createRoot(document.getElementById('store')!).render(<QueryClientProvider client={new QueryClient()}>
  <ModuleHostProvider value={host}><ConfirmationProvider><AppStore /></ConfirmationProvider></ModuleHostProvider>
</QueryClientProvider>);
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
