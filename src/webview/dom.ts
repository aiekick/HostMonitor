/** Creates an element with its class and its content. Text is never read as HTML: it comes from the machine. */
export function element<K extends keyof HTMLElementTagNameMap>(
    aTag: K, aClass = '', ...aChildren: (Node | string)[]
): HTMLElementTagNameMap[K] {
    const node = document.createElement(aTag);
    if (aClass) {
        node.className = aClass;
    }
    node.append(...aChildren);
    return node;
}

/** Writes only what changed: the page is refreshed every second. */
export function setText(aNode: HTMLElement, aText: string): void {
    if (aNode.textContent !== aText) {
        aNode.textContent = aText;
    }
}

export function setTitle(aNode: HTMLElement, aTitle: string): void {
    if (aNode.title !== aTitle) {
        aNode.title = aTitle;
    }
}

/** Keeps as many children as items, creating and removing at the end. */
export function matchChildren<T extends { root: HTMLElement }>(aHost: HTMLElement, aViews: T[], aCount: number, aCreate: () => T): void {
    while (aViews.length > aCount) {
        aViews.pop()?.root.remove();
    }
    while (aViews.length < aCount) {
        const view = aCreate();
        aViews.push(view);
        aHost.append(view.root);
    }
}

/** Blue, then the alert colors when it fills up. */
export function alertLevel(aPercent: number): 'normal' | 'warning' | 'critical' {
    return aPercent >= 92 ? 'critical' : aPercent >= 80 ? 'warning' : 'normal';
}

export class Meter {
    public readonly root = element('div', 'meter');
    private readonly fill = element('div', 'meter-fill');

    public constructor(aLabel: string) {
        this.root.append(this.fill);
        this.root.setAttribute('role', 'meter');
        this.root.setAttribute('aria-valuemin', '0');
        this.root.setAttribute('aria-valuemax', '100');
        this.root.setAttribute('aria-label', aLabel);
    }

    public set(aPercent: number): void {
        this.fill.style.width = `${aPercent}%`;
        this.fill.dataset.level = alertLevel(aPercent);
        this.root.setAttribute('aria-valuenow', String(Math.round(aPercent)));
    }
}
