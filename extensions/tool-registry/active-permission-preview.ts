import type { Component } from "@earendil-works/pi-tui";

// Pi can load the permission and renderer entrypoints through separate module
// loaders. They still share this process-local, weak registry of live cards.
const pendingKey = Symbol.for("pi-extensions.active-permission-tool-cards");
const shared = globalThis as typeof globalThis & {
  [pendingKey]?: Map<string, WeakRef<PendingToolCard>>;
};
const pending = (shared[pendingKey] ??= new Map());
const releaseCard = new FinalizationRegistry<{
  id: string;
  reference: WeakRef<PendingToolCard>;
}>(({ id, reference }) => {
  if (pending.get(id) === reference) pending.delete(id);
});

class PendingToolCard implements Component {
  #preview?: { text: string; component: Component };

  constructor(
    public normal: Component,
    public renderPreview: (text: string, normal: Component) => Component,
  ) {}

  show(text: string): () => void {
    const preview = { text, component: this.renderPreview(text, this.normal) };
    this.#preview = preview;
    return () => {
      if (this.#preview === preview) this.#preview = undefined;
    };
  }

  update(
    normal: Component,
    renderPreview: (text: string, normal: Component) => Component,
  ): void {
    this.normal = normal;
    this.renderPreview = renderPreview;
    if (this.#preview)
      this.#preview.component = renderPreview(this.#preview.text, normal);
  }

  invalidate(): void {
    this.normal.invalidate();
    this.#preview?.component.invalidate();
  }

  render(width: number): string[] {
    return (this.#preview?.component ?? this.normal).render(width);
  }
}

export function renderWithActivePermissionPreview(
  context: {
    toolCallId: string;
    isPartial: boolean;
    lastComponent?: Component;
  },
  render: (previous: Component | undefined) => Component,
  renderPreview: (text: string, normal: Component) => Component,
): Component {
  const id = context.toolCallId;
  const card = pending.get(id)?.deref();
  const normal = render(card?.normal ?? context.lastComponent);
  if (!context.isPartial) {
    pending.delete(id);
    return normal;
  }
  if (card) {
    card.update(normal, renderPreview);
    return card;
  }
  const next = new PendingToolCard(normal, renderPreview);
  const reference = new WeakRef(next);
  pending.set(id, reference);
  releaseCard.register(next, { id, reference });
  return next;
}

/** Place the full review above the prompt if this tool has a compatible card. */
export function putPermissionPreviewInToolCard(
  toolCallId: string,
  text: string,
): (() => void) | undefined {
  return pending.get(toolCallId)?.deref()?.show(text);
}
