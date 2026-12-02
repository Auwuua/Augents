import {
  getManagedState,
  listManagedState,
  listManagedStateSources,
  mutateManagedState,
  setManagedStateGrant,
} from '../../modules/managed-state/commands.js';
import { registerResource } from '../crud.js';

registerResource({
  name: 'state entry',
  plural: 'state',
  table: 'managed_state_objects',
  idColumn: 'key',
  scopeField: 'agent_group_id',
  description: 'Read and update this session group’s durable memory and work documents.',
  columns: [],
  operations: {},
  customOperations: {
    list: {
      access: 'open',
      description: 'List current entries. Use --kind memory|work_document and optional --after <last-key>.',
      handler: listManagedState,
    },
    get: {
      access: 'open',
      description: 'Read an entry as data. Use --kind and --key. The local operator may add --group and --revision.',
      handler: getManagedState,
    },
    sources: {
      access: 'open',
      description: 'List recent message and task-result IDs eligible as sources for this session.',
      handler: listManagedStateSources,
    },
    put: {
      access: 'open',
      description:
        'Create or update an entry. Use --kind, --key, --expected-revision (0 for create), and --body. ' +
        'For memory add --category semantic|episodic|relationship|prospective|experience. ' +
        'In a session use --source-kind and --source-id from state sources. For a retry reuse --request-key.',
      handler: (args, ctx) => mutateManagedState('put', args, ctx),
    },
    delete: {
      access: 'open',
      description:
        'Delete the current entry with --kind, --key, --expected-revision and, in a session, --source-kind and --source-id.',
      handler: (args, ctx) => mutateManagedState('delete', args, ctx),
    },
    grant: {
      access: 'open',
      hostOnly: true,
      description: 'Enable writes from sessions in --group <id> for --kind memory|work_document.',
      handler: (args, ctx) => setManagedStateGrant(args, ctx, true),
    },
    revoke: {
      access: 'open',
      hostOnly: true,
      description: 'Disable writes from sessions in --group <id> for --kind memory|work_document.',
      handler: (args, ctx) => setManagedStateGrant(args, ctx, false),
    },
  },
});
