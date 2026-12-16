import { Text, type Component } from "@earendil-works/pi-tui";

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

type PermissionPreviewPlacement =
  { kind: "card"; text: string } | { kind: "prompt" };

export function permissionCallReference(toolCallId: string): string {
  return `Tool call: ${JSON.stringify(toolCallId)}`;
}

class PendingToolCard implements Component {
  #preview?: {
    placement: PermissionPreviewPlacement;
    component: Component;
    reference: Text;
  };

  constructor(
    public normal: Component,
    public renderPreview: (text: string, normal: Component) => Component,
  ) {}

  show(placement: PermissionPreviewPlacement, reference: string): () => void {
    const preview = {
      placement,
      reference: new Text(reference, 0, 0),
      component:
        placement.kind === "card"
          ? this.renderPreview(placement.text, this.normal)
          : new Text(
              "Bash command shown in the active permission prompt.",
              0,
              0,
            ),
    };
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
    if (this.#preview?.placement.kind === "card") {
      this.#preview.component = renderPreview(
        this.#preview.placement.text,
        normal,
      );
    }
  }

  invalidate(): void {
    this.normal.invalidate();
    this.#preview?.component.invalidate();
    this.#preview?.reference.invalidate();
  }

  render(width: number): string[] {
    const preview = this.#preview;
    return preview
      ? [...preview.reference.render(width), ...preview.component.render(width)]
      : this.normal.render(width);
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

/** Bind the live card to the active review until the returned cleanup runs. */
export function putPermissionPreviewInToolCard(
  toolCallId: string,
  placement: PermissionPreviewPlacement,
): (() => void) | undefined {
  return pending
    .get(toolCallId)
    ?.deref()
    ?.show(placement, permissionCallReference(toolCallId));
}
