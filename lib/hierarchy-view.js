const { ListViewport, CompositeDisposable, Emitter, waitWithSignal } = require("lumine");
const { fileURLToPath } = require("url");
const path = require("path");
const { HIERARCHIES, OTHER_DIRECTION } = require("./hierarchies");

const HIERARCHY_URI = "lumine://hierarchy-view";

// LSP SymbolKind numbers to names, per the protocol specification.
const SYMBOL_KINDS = {
  1: "file",
  2: "module",
  3: "namespace",
  4: "package",
  5: "class",
  6: "method",
  7: "property",
  8: "field",
  9: "constructor",
  10: "enum",
  11: "interface",
  12: "function",
  13: "variable",
  14: "constant",
  15: "string",
  16: "number",
  17: "boolean",
  18: "array",
  19: "object",
  20: "key",
  21: "null",
  22: "enum-member",
  23: "struct",
  24: "event",
  25: "operator",
  26: "type-parameter",
};

// The dock item. Renders one prepared hierarchy item as the root of a lazily
// expanded tree, in one of the two directions of one of the two hierarchies —
// see `hierarchies.js`. Children are fetched on first expansion and cached per
// node; switching direction re-queries. One item serves both hierarchies, so
// running a type command over a displayed call tree replaces it and retitles
// the tab.
class HierarchyView {
  constructor({ kind = "call", direction = "up" } = {}) {
    this.emitter = new Emitter();
    this.disposables = new CompositeDisposable();
    this.iconDisposables = new CompositeDisposable();
    this.kind = kind;
    this.direction = direction;
    this.session = null;
    this.root = null;
    this.nodes = new Map();
    this.nodeId = 1;
    this.selectedId = null;
    this.destroyed = false;
    this.retired = false;
    this.treeRevision = 0;
    this.childRequests = new Set();
    this.serviceEdge = null;
    this.pendingRequest = null;
    this.status = null;

    this.element = document.createElement("div");
    this.element.className = "hierarchy-view tool-panel tab-content-separated";
    this.element.tabIndex = -1;

    this.header = document.createElement("div");
    this.header.className = "hierarchy-view-header";
    this.directionLabel = document.createElement("span");
    this.directionLabel.className = "hierarchy-view-direction icon icon-arrow-left";
    this.switchButton = document.createElement("button");
    this.switchButton.type = "button";
    this.switchButton.className = "hierarchy-view-switch btn btn-xs icon icon-git-compare";
    this.switchButton.addEventListener("click", () => this.switchDirection());
    this.header.appendChild(this.directionLabel);
    this.header.appendChild(this.switchButton);

    this.list = document.createElement("div");
    this.list.className = "hierarchy-view-list";
    this.list.setAttribute("data-scrollbar", "auto");
    this.tree = document.createElement("ul");
    this.tree.className =
      "hierarchy-view-tree hierarchy-view-tree-root list-tree has-collapsable-children";
    this.tree.setAttribute("role", "tree");
    this.viewport = new ListViewport(this.list, this.tree, {
      // IDs restart when the server, root or direction changes. A node
      // object belongs to exactly one tree and keeps its icon subscription.
      key: (node) => node,
      mount: (node) => this.renderNode(node),
    });
    this.navigation = lumine.scrollbars.createPageScroller(this.element, {
      viewport: this.list,
      wheel: true,
      onScroll: this.viewport.refresh,
    });
    this.disposables.add(this.navigation, this.viewport);

    this.element.appendChild(this.header);
    this.element.appendChild(this.list);

    this.element.addEventListener("click", (event) => this.handleClick(event));
    this.element.addEventListener("focus", () => {
      if (!this.selectedId && this.root) this.select(this.root.id);
    });

    this.disposables.add(
      lumine.commands.add(this.element, {
        "core:move-up": (event) => {
          event.stopImmediatePropagation();
          this.moveDelta(-1);
        },
        "core:move-down": (event) => {
          event.stopImmediatePropagation();
          this.moveDelta(1);
        },
        "core:move-left": (event) => {
          event.stopImmediatePropagation();
          this.collapseSelected();
        },
        "core:move-right": (event) => {
          event.stopImmediatePropagation();
          this.expandSelected();
        },
        "core:confirm": (event) => {
          event.stopImmediatePropagation();
          this.openSelected();
        },
      }),
    );

    this.render();
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.retire();
    this.iconDisposables.dispose();
    this.disposables.dispose();
    this.emitter.emit("did-destroy");
    this.emitter.dispose();
    this.element.remove();
  }

  isDestroyed() {
    return this.destroyed;
  }

  retire() {
    this.sourceSubscriptions?.dispose();
    this.sourceSubscriptions = null;
    this.retired = true;
    this.serviceEdge = null;
    const request = this.pendingRequest;
    this.pendingRequest = null;
    this.invalidateTree();
    request?.dispose();
  }

  invalidateTree() {
    this.treeRevision++;
    const pending = [...this.childRequests];
    this.childRequests.clear();
    for (const request of pending) request.abort();
  }

  clearTree() {
    this.session = null;
    this.root = null;
    this.selectedId = null;
    this.nodes.clear();
  }

  retireService(edge) {
    if (this.serviceEdge !== edge) return;
    this.serviceEdge = null;
    const request = this.pendingRequest;
    this.pendingRequest = null;
    this.sourceSubscriptions?.dispose();
    this.sourceSubscriptions = null;
    this.status = null;
    this.clearTree();
    this.invalidateTree();
    request?.dispose();
    this.render();
  }

  onDidDestroy(callback) {
    return this.emitter.on("did-destroy", callback);
  }

  // The tab renders the title and the icon once and then follows these, so a
  // switch from one hierarchy to the other has to announce itself or the tab
  // goes on saying "Call Hierarchy" over a tree of supertypes.
  onDidChangeTitle(callback) {
    return this.emitter.on("did-change-title", callback);
  }

  onDidChangeIcon(callback) {
    return this.emitter.on("did-change-icon", callback);
  }

  getTitle() {
    return HIERARCHIES[this.kind].title;
  }

  getURI() {
    return HIERARCHY_URI;
  }

  getIconName() {
    return HIERARCHIES[this.kind].iconName;
  }

  getDefaultLocation() {
    return lumine.config.get("hierarchy-view.dockSide") === "left" ? "left" : "right";
  }

  getAllowedLocations() {
    // The workspace picks the first location indicated in this array.
    return this.getDefaultLocation() === "left" ? ["left", "right"] : ["right", "left"];
  }

  isPermanentDockItem() {
    return false;
  }

  serialize() {
    return {
      deserializer: "hierarchy-view/HierarchyView",
      kind: this.kind,
      direction: this.direction,
    };
  }

  getPreferredWidth() {
    this.list.style.width = "min-content";
    const result = this.list.offsetWidth;
    this.list.style.width = "";
    return result;
  }

  toggle() {
    if (this.retired) return;
    return lumine.workspace.toggleDockItem(this);
  }

  isFocused() {
    const active = document.activeElement;
    return this.element === active || this.element.contains(active);
  }

  // Reveal and focus the panel, or hand focus back to the editor when it
  // already has it. This is what the keystroke binds rather than `toggle`:
  // pressing it a second time should return you to your work, not hide a panel
  // you are looking at.
  async toggleFocus() {
    if (this.retired) return;
    if (this.isFocused()) {
      lumine.workspace.getCenter().getActivePane().activate();
      return;
    }
    this.show({ focus: true });
  }

  show({ focus = false } = {}) {
    return !this.retired && lumine.workspace.showDockItem(this, { focus }) === this;
  }

  beginRequest(request, kind, direction, serviceEdge) {
    const previous = this.pendingRequest;
    this.pendingRequest = request;
    this.serviceEdge = serviceEdge;
    this.status = null;
    this.sourceSubscriptions?.dispose();
    this.sourceSubscriptions = null;
    this.clearTree();
    this.setHierarchy(kind, direction);
    previous?.dispose();
    if (this.pendingRequest !== request || this.retired) return false;
    this.render();
    return this.show();
  }

  finishRequest(request, status = null) {
    if (this.retired || this.pendingRequest !== request) return;
    this.pendingRequest = null;
    this.serviceEdge = null;
    this.status = status;
    this.render();
  }

  // Show `item` (a prepared hierarchy item) as the tree root, querying `kind`
  // in `direction`. `session` is the server that prepared the item, and serves
  // every request in the tree: an item's `data` is opaque and means nothing to
  // any other server.
  showItem(session, item, kind, direction, editor = null, request = null) {
    if (this.retired || (request && (this.pendingRequest !== request || !request.current())))
      return;
    this.pendingRequest = null;
    if (!request) this.serviceEdge = null;
    this.status = null;
    this.sourceSubscriptions?.dispose();
    this.sourceSubscriptions = null;
    if (editor) {
      const clear = () => {
        this.clearTree();
        this.invalidateTree();
        this.render();
      };
      this.sourceSubscriptions = new CompositeDisposable(
        editor.onDidChangeGrammar(() => {
          if (editor.getGrammar?.() === lumine.grammars.nullGrammar) clear();
        }),
        editor.onDidDestroy(clear),
      );
    }
    this.session = session;
    this.nodes.clear();
    this.nodeId = 1;
    this.root = this.createNode(item, null, null);
    this.selectedId = this.root.id;
    this.setHierarchy(kind, direction);
    this.render();
    if (!request) this.show();
  }

  setHierarchy(kind, direction) {
    if (this.retired) return;
    const changed = this.kind !== kind;
    this.kind = kind;
    this.direction = direction;
    // Install the new kind and direction before old abort handlers can re-enter.
    this.invalidateTree();
    if (changed && this.kind === kind && !this.retired) {
      this.emitter.emit("did-change-title", this.getTitle());
      this.emitter.emit("did-change-icon", this.getIconName());
    }
  }

  switchDirection() {
    this.setDirection(OTHER_DIRECTION[this.direction]);
  }

  // Re-query the current root in the other direction. Cached children are
  // direction-specific, so the tree is rebuilt from the root item. The item
  // itself is direction-independent, so this needs no second prepare.
  setDirection(direction) {
    if (this.retired) return;
    this.direction = direction;
    if (this.root) {
      const item = this.root.item;
      this.nodes.clear();
      this.nodeId = 1;
      this.root = this.createNode(item, null, null);
      this.selectedId = this.root.id;
    }
    this.invalidateTree();
    this.render();
  }

  createNode(item, fromRanges, parent) {
    const node = {
      id: String(this.nodeId++),
      item,
      fromRanges,
      parent,
      children: null,
      expanded: false,
      leaf: false,
      pending: false,
    };
    this.nodes.set(node.id, node);
    return node;
  }

  selectedNode() {
    return this.selectedId ? (this.nodes.get(this.selectedId) ?? null) : null;
  }

  // Fetch the next level for `node`. Returns child nodes, or null when the
  // request failed (so a retry stays possible).
  async fetchChildren(node) {
    const revision = this.treeRevision;
    const session = this.session;
    if (!session || !this.isCurrentNode(node, revision)) return null;
    const { title } = HIERARCHIES[this.kind];
    const { method, key } = HIERARCHIES[this.kind][this.direction];
    const controller = new AbortController();
    const { signal } = controller;
    this.childRequests.add(controller);
    let results;
    try {
      results = await waitWithSignal(
        session.request(method, { item: node.item }, { signal }),
        signal,
        () => null,
      );
    } catch (error) {
      if (!this.isCurrentNode(node, revision) || this.session !== session) return null;
      lumine.notifications.addWarning(`${title} request failed`, {
        detail: error?.message ?? String(error),
        persistent: true,
      });
      return null;
    } finally {
      this.childRequests.delete(controller);
    }
    if (!this.isCurrentNode(node, revision) || this.session !== session) return null;
    // Unwrap by direction rather than coalescing `from ?? to`: an
    // outgoingCalls reply that wrongly carried `from` used to half-work.
    return (results ?? []).map((result) =>
      this.createNode(key ? result[key] : result, result.fromRanges, node),
    );
  }

  async expand(node) {
    const revision = this.treeRevision;
    if (!this.isCurrentNode(node, revision)) return;
    if (node.leaf || node.expanded || node.pending) return;
    if (node.children === null) {
      node.pending = true;
      try {
        const children = await this.fetchChildren(node);
        if (!this.isCurrentNode(node, revision)) return;
        if (children === null) return;
        node.children = children;
      } finally {
        node.pending = false;
      }
      if (node.children.length === 0) {
        node.leaf = true;
        this.render();
        return;
      }
    }
    node.expanded = true;
    this.render();
  }

  isCurrentNode(node, revision) {
    return (
      !this.retired &&
      this.serviceEdge?.delivery?.live !== false &&
      this.treeRevision === revision &&
      this.nodes.get(node?.id) === node
    );
  }

  collapse(node) {
    if (!node.expanded) return;
    node.expanded = false;
    // Descendants of a collapsed node leave the DOM, so keep the selection on
    // something visible: the collapsed node itself.
    this.selectedId = node.id;
    this.render();
  }

  toggleNode(node) {
    if (!this.isCurrentNode(node, this.treeRevision) || node.leaf) return;
    lumine.scrollbars.reveal(this.list);
    if (node.expanded) {
      this.collapse(node);
    } else {
      this.expand(node);
    }
  }

  expandSelected() {
    const node = this.selectedNode();
    if (!node) return;
    lumine.scrollbars.reveal(this.list);
    if (!node.expanded) {
      this.expand(node);
    } else if (node.children?.length) {
      this.select(node.children[0].id);
    }
  }

  collapseSelected() {
    const node = this.selectedNode();
    if (!node) return;
    lumine.scrollbars.reveal(this.list);
    if (node.expanded) {
      this.collapse(node);
    } else if (node.parent) {
      this.select(node.parent.id);
    }
  }

  openSelected() {
    const node = this.selectedNode();
    if (!node) return;
    this.openNode(node);
  }

  openNode(node) {
    if (!this.isCurrentNode(node, this.treeRevision)) return;
    const item = node.item;
    const filePath = item.uri?.startsWith("file:") ? fileURLToPath(item.uri) : null;
    if (!filePath) return;
    const { line, character } = item.selectionRange?.start ??
      item.range?.start ?? { line: 0, character: 0 };
    lumine.scrollbars.reveal(this.list);
    lumine.workspace.open(filePath, {
      initialLine: line,
      initialColumn: character,
      pending: true,
    });
  }

  handleClick(event) {
    if (event.button !== 0 || (process.platform === "darwin" && event.ctrlKey)) return;
    const li = event.target?.closest("li.hierarchy-view-entry");
    if (!li || !this.element.contains(li)) return;
    const node = this.nodes.get(li.dataset.id);
    if (!node) return;
    this.select(node.id);
    // The disclosure caret is generated content on the row's left edge; a
    // click left of the name span lands in that zone and toggles expansion.
    const name = li.firstElementChild?.querySelector(".hierarchy-view-name");
    if (!node.leaf && name && event.clientX < name.getBoundingClientRect().left) {
      this.toggleNode(node);
      return;
    }
    this.openNode(node);
  }

  moveDelta(delta) {
    const { items, positions } = this.viewport;
    if (!items.length) return;
    lumine.scrollbars.reveal(this.list);
    const index = (positions.get(this.selectedNode()) ?? -1) + delta;
    this.select(items[Math.min(items.length - 1, Math.max(0, index))].id);
  }

  select(id) {
    const index = this.viewport.positions.get(this.nodes.get(id));
    if (index == null) return;
    this.navigation.interrupt();
    this.list.querySelector("li.selected")?.classList.remove("selected");
    this.selectedId = id;
    this.viewport.reveal(index)?.classList.add("selected");
  }

  rowTitle(item) {
    const kind = SYMBOL_KINDS[item.kind] ?? "unknown";
    const filePath = item.uri?.startsWith("file:") ? fileURLToPath(item.uri) : null;
    const line = (item.selectionRange?.start?.line ?? item.range?.start?.line ?? 0) + 1;
    const location = filePath ? ` — ${path.basename(filePath)}:${line}` : "";
    return `${item.name} (${kind})${location}`;
  }

  renderRow(node, resources) {
    const row = document.createElement("div");
    row.className = "hierarchy-view-item";
    row.title = this.rowTitle(node.item);

    const name = document.createElement("span");
    name.className = "hierarchy-view-name";
    name.textContent = node.item.name;
    resources.add(
      lumine.icons.applyTo(
        name,
        { kind: SYMBOL_KINDS[node.item.kind] ?? "unknown", context: "hierarchy-view" },
        { setData: false },
      ),
    );
    row.appendChild(name);

    if (node.fromRanges?.length > 1) {
      const badge = document.createElement("span");
      badge.className = "hierarchy-view-count badge badge-flexible";
      badge.textContent = String(node.fromRanges.length);
      row.appendChild(badge);
    }

    const filePath = node.item.uri?.startsWith("file:") ? fileURLToPath(node.item.uri) : null;
    const detailText = node.item.detail || (filePath ? path.basename(filePath) : "");
    if (detailText) {
      const detail = document.createElement("span");
      detail.className = "hierarchy-view-detail";
      detail.textContent = detailText;
      row.appendChild(detail);
    }
    return row;
  }

  renderNode(node) {
    const li = document.createElement("li");
    li.dataset.id = node.id;
    li.className = "hierarchy-view-entry";
    li.style.paddingLeft = node.depth * 17 + "px";
    li.setAttribute("role", "treeitem");
    li.setAttribute("aria-level", String(node.depth + 1));
    const resources = new CompositeDisposable();
    const icons = this.iconDisposables;
    icons.add(resources);
    const row = this.renderRow(node, resources);
    li.appendChild(row);
    const rebind = () => {
      li.classList.toggle("list-item", node.leaf);
      li.classList.toggle("list-nested-item", !node.leaf);
      li.classList.toggle("collapsed", !node.leaf && !node.expanded);
      li.classList.toggle("selected", node.id === this.selectedId);
      row.classList.toggle("list-item", !node.leaf);
      if (node.leaf) li.removeAttribute("aria-expanded");
      else if (li.getAttribute("aria-expanded") !== String(node.expanded))
        li.setAttribute("aria-expanded", String(node.expanded));
    };
    rebind();
    return {
      element: li,
      rebind,
      destroy: () => {
        icons.remove(resources);
        resources.dispose();
      },
    };
  }

  render() {
    if (this.retired) return;
    const hierarchy = HIERARCHIES[this.kind];
    const direction = hierarchy[this.direction];
    this.directionLabel.className = `hierarchy-view-direction icon ${direction.icon}`;
    this.directionLabel.textContent = direction.label;
    this.switchButton.disabled = Boolean(this.pendingRequest);
    this.switchButton.title = direction.switchTitle;
    this.switchButton.setAttribute("aria-label", direction.switchTitle);

    if (this.pendingRequest || !this.root) {
      this.viewport.setItems([]);
      this.list.textContent = "";
    }
    this.element.setAttribute("aria-busy", String(Boolean(this.pendingRequest)));
    this.list.classList.toggle("panel-empty-state", !this.pendingRequest && !this.root);
    if (this.pendingRequest) {
      this.list.append(
        lumine.views.createDockLoadingView({
          icon: this.getIconName(),
          message: "Loading hierarchy…",
        }),
      );
      return;
    }
    if (!this.root) {
      const background = document.createElement("background-tips");
      const message = document.createElement("ul");
      message.className = "centered background-message";
      const line = document.createElement("li");
      line.textContent = this.status ?? hierarchy.empty;
      message.appendChild(line);
      background.appendChild(message);
      this.list.appendChild(background);
      return;
    }
    if (this.tree.parentElement !== this.list) this.list.replaceChildren(this.tree);
    const rows = [];
    const stack = [this.root];
    while (stack.length) {
      const node = stack.pop();
      node.depth = node.parent ? node.parent.depth + 1 : 0;
      rows.push(node);
      if (node.expanded && node.children)
        for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]);
    }
    if (this.selectedId && !this.nodes.has(this.selectedId)) this.selectedId = this.root.id;
    this.viewport.setItems(rows);
  }
}

module.exports = HierarchyView;
