'use client';
import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { useToast } from '@/components/ui/Toast';
import { ConfirmAction } from '@/components/ui/ConfirmAction';
import { addCatalogItemAction, removeCatalogItemAction } from '@/lib/ui-actions/settings-actions';
import { CATALOG_KINDS, CATALOG_VALUE_MAX } from '@/lib/settings-rules';
import { SettingsSection } from './SettingsKit';

type Item = { id: number; value: string };

// The four lists that feed plan forms, proxy registration and checkout
// locations. Add and remove apply at once (a list is not a draft); remove asks
// first, and the server refuses when a plan or proxy still uses the value.
export function CatalogManager({ items }: { items: Record<string, Item[]> }) {
  const router = useRouter();
  const toast = useToast();
  const [pending, start] = useTransition();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [removing, setRemoving] = useState<{ id: number; value: string; one: string } | null>(null);

  function add(kind: string, one: string) {
    const value = (drafts[kind] ?? '').trim();
    if (!value || pending) return;
    start(async () => {
      try {
        const r = await addCatalogItemAction(kind, value);
        toast('Added', `${r.value} · ${one}`, 'success');
        setDrafts(d => ({ ...d, [kind]: '' }));
        router.refresh();
      } catch (e: any) { toast('Not added', e.message, 'warning'); }
    });
  }
  function remove(id: number, value: string) {
    // Rejects on failure so the confirm dialog stays open and shows why
    // (for example "2 plans use this location").
    return new Promise<void>((resolve, reject) => start(async () => {
      try {
        await removeCatalogItemAction(id);
        toast('Removed', value, 'success');
        router.refresh();
        resolve();
      } catch (e) { reject(e); }
    }));
  }

  return (
    <>
      <SettingsSection
        title="Catalog lists"
        badge={<span className="chip muted">Applies immediately</span>}
        desc="The choices offered when you create a plan or register a proxy. Locations also decide which plans clients can buy. A value cannot be removed while a plan uses it or a proxy is registered with it."
      >
        <div className="catalog-grid">
          {CATALOG_KINDS.map(k => {
            const list = items[k.kind] ?? [];
            return (
              <div className="catalog-card" key={k.kind}>
                <div className="catalog-card-head">
                  <span className="catalog-card-title">{k.label}</span>
                  <span className="catalog-card-count">{list.length}</span>
                </div>
                <div className="catalog-list">
                  {list.length === 0
                    ? <span className="catalog-empty">None yet</span>
                    : list.map(i => {
                      // "Default Pool" is the built-in plan-create default —
                      // no delete affordance (server guard mirrors this).
                      const builtIn = k.kind === 'POOL' && i.value === 'Default Pool';
                      return (
                        <span className="catalog-tag" key={i.id}>
                          {k.kind === 'DURATION' ? `${i.value} days` : i.value}
                          {builtIn
                            ? <span className="catalog-card-count" style={{ paddingRight: 6 }}>built-in</span>
                            : <button type="button" disabled={pending} onClick={() => setRemoving({ id: i.id, value: i.value, one: k.one })} aria-label={`Remove ${i.value}`}>×</button>}
                        </span>
                      );
                    })}
                </div>
                <div className="catalog-add">
                  <input
                    value={drafts[k.kind] ?? ''}
                    maxLength={CATALOG_VALUE_MAX}
                    inputMode={k.kind === 'DURATION' ? 'numeric' : undefined}
                    placeholder={k.kind === 'DURATION' ? 'Add a duration in days…' : `Add a ${k.one}…`}
                    aria-label={`New ${k.one}`}
                    onChange={e => setDrafts({ ...drafts, [k.kind]: e.target.value })}
                    onKeyDown={e => { if (e.key === 'Enter') add(k.kind, k.one); }}
                  />
                  <button type="button" disabled={pending || !(drafts[k.kind] ?? '').trim()} onClick={() => add(k.kind, k.one)}>Add</button>
                </div>
              </div>
            );
          })}
        </div>
      </SettingsSection>

      <ConfirmAction
        open={!!removing} onClose={() => setRemoving(null)}
        title={`Remove “${removing?.value ?? ''}”?`} entityLabel={`Catalog · ${removing?.one ?? ''}`}
        message={`It disappears from the ${removing?.one ?? ''} choices in plan and proxy forms.`}
        impact={['Refused while a plan uses it or a proxy is registered with it', 'You can add the same value again later']}
        confirmLabel="Remove" confirmTone="danger"
        onConfirm={async () => { if (removing) await remove(removing.id, removing.value); }}
      />
    </>
  );
}
