const { CompositeDisposable, Disposable, ServiceSelection, SourceRequest } = require("lumine");
const { pathToFileURL } = require("url");
const HierarchyView = require("./hierarchy-view");
const { HIERARCHIES } = require("./hierarchies");

class HierarchyViewPackage {
  provideBackgroundTips() {
    return {
      packageName: "hierarchy-view",
      tips: [
        "{% if keys['hierarchy-view:incoming-calls'] %}You can list the callers of the symbol under the cursor with {{ 'hierarchy-view:incoming-calls' | keystroke }}{% else %}You can walk the callers and the callees of a symbol as a lazily expanded tree.{% endif %}",
        "{% if keys['hierarchy-view:supertypes'] %}You can list the base types of the symbol under the cursor with {{ 'hierarchy-view:supertypes' | keystroke }}{% else %}You can walk the supertypes and the subtypes of a type as a lazily expanded tree.{% endif %}",
      ],
    };
  }

  constructor() {
    this.view = null;
    this.subscriptions = null;
    this.services = null;
  }

  activate() {
    this.services = new ServiceSelection();
    this.subscriptions = new CompositeDisposable();
    const hierarchyCommands = {
      "hierarchy-view:incoming-calls": {
        description: "List what calls the symbol under the cursor.",
        didDispatch: (event) => this.showHierarchy("call", "up", event),
      },
      "hierarchy-view:outgoing-calls": {
        description: "List what the symbol under the cursor calls.",
        didDispatch: (event) => this.showHierarchy("call", "down", event),
      },
      "hierarchy-view:supertypes": {
        description: "List the types the one under the cursor inherits from.",
        didDispatch: (event) => this.showHierarchy("type", "up", event),
      },
      "hierarchy-view:subtypes": {
        description: "List the types that inherit from the one under the cursor.",
        didDispatch: (event) => this.showHierarchy("type", "down", event),
      },
    };
    for (const descriptor of Object.values(hierarchyCommands))
      descriptor.isAvailable = ({ target }) => {
        const editor = lumine.workspace.getTextEditorForElement(target, { includeMini: false });
        return Boolean(
          this.services?.current && editor && editor.getGrammar() !== lumine.grammars.nullGrammar,
        );
      };
    this.subscriptions.add(
      lumine.commands.add("lumine-text-editor:not([mini])", hierarchyCommands),
      lumine.commands.add("lumine-workspace", {
        "hierarchy-view:toggle": () => this.getView().toggle(),
        "hierarchy-view:toggle-focus": () => this.getView().toggleFocus(),
      }),
    );
  }

  async deactivate() {
    const owner = this.subscriptions;
    const view = this.view;
    this.subscriptions = null;
    this.services?.dispose();
    this.services = null;
    view?.retire();
    owner?.dispose();
    if (view) {
      const pane = lumine.workspace.paneForItem(view);
      if (pane) {
        await pane.destroyItem(view, true);
      } else {
        view.destroy();
      }
    }
  }

  consumeIde(service, delivery) {
    const services = this.services;
    if (!services || (delivery && !delivery.live)) return new Disposable();
    const edge = { service, delivery };
    const registration = services.add(edge, delivery);
    // A replacement may supersede preparation, but a displayed tree still
    // belongs to the provider that created its opaque hierarchy items.
    this.view?.pendingRequest?.dispose();
    lumine.commands.invalidateAvailability();
    return new Disposable(() => {
      registration.dispose();
      if (this.services !== services) return;
      this.view?.retireService(edge);
      lumine.commands.invalidateAvailability();
    });
  }

  getView(options) {
    if (this.view === null || this.view.retired) {
      const view = new HierarchyView(options);
      this.view = view;
      view.onDidDestroy(() => {
        if (this.view === view) this.view = null;
      });
    }
    return this.view;
  }

  deserializeHierarchyView(state) {
    return this.getView({
      kind: state?.kind === "type" ? "type" : "call",
      direction: state?.direction === "down" ? "down" : "up",
    });
  }

  // Prepare `kind` for the symbol under the cursor and show its first item as
  // the tree root in the dock, queried in `direction`.
  //
  // The session that prepares the root serves the whole tree. Two servers on
  // one file is normal — a type checker beside a linter — so the one to ask is
  // the one that says it can answer, not whichever adapter registered first.
  // And a prepared item carries an opaque `data` that means something only to
  // the server that minted it, so every expansion has to go back to that same
  // session rather than being re-routed per request.
  async showHierarchy(kind, direction, event) {
    const owner = this.subscriptions;
    if (!owner || owner.disposed) return;
    const services = this.services;
    const edge = services?.current;
    const service = edge?.service;
    const { prepare, feature, title, noun } = HIERARCHIES[kind];
    const editor = event
      ? lumine.workspace.getTextEditorForElement(event.target, { includeMini: false })
      : (lumine.workspace.getActiveEmbeddedTextEditor() ?? lumine.workspace.getActiveTextEditor());
    if (!editor) return;
    if (editor.getGrammar?.() === lumine.grammars.nullGrammar) return;
    if (!service) {
      lumine.notifications.addInfo(
        `The ${noun} is unavailable: no language-server hub is connected.`,
      );
      return;
    }
    const filePath = editor.getPath();
    const request = new SourceRequest(editor, owner);
    // Read the cursor before the first await: resolving sessions waits for
    // each to finish starting, and the caret can move while a cold server
    // comes up.
    const position = editor.getCursorBufferPosition();
    const view = this.getView({ kind, direction });
    const current = () =>
      this.subscriptions === owner &&
      this.services === services &&
      services.current === edge &&
      view.pendingRequest === request &&
      request.current();
    let status = null;
    try {
      if (!view.beginRequest(request, kind, direction, edge) || !current()) return;
      let sessions;
      try {
        sessions = await request.wait(
          service.activeSessionsForEditor(editor, { signal: request.signal }),
        );
      } catch (error) {
        if (!current()) return;
        status = error?.message ?? String(error);
        throw error;
      }
      if (!current()) return;
      if (sessions.length === 0) {
        status = "No language server is active for this file.";
        lumine.notifications.addInfo(status);
        return;
      }
      // supports() consults the dynamic registrations before the static
      // capability and honours the adapter's feature switch. Reading
      // `capabilities.<x>HierarchyProvider` directly finds nothing for a server
      // that registered the capability after the handshake.
      const session = sessions.find((candidate) => candidate.supports(prepare, editor, feature));
      if (!session) {
        const name = sessions.length === 1 ? sessions[0].adapter?.displayName : null;
        status = name
          ? `The ${name} does not support ${noun}.`
          : `No language server for this file supports ${noun}.`;
        lumine.notifications.addInfo(status);
        return;
      }

      let items;
      try {
        items = await request.wait(
          session.request(
            prepare,
            {
              textDocument: { uri: pathToFileURL(filePath).href },
              position: { line: position.row, character: position.column },
            },
            { editor, signal: request.signal },
          ),
        );
      } catch (error) {
        if (!current()) return;
        status = error?.message ?? String(error);
        lumine.notifications.addWarning(`${title} request failed`, {
          detail: status,
          dismissable: true,
        });
        return;
      }
      if (!current()) return;
      if (!items || items.length === 0) {
        status = "No symbol at cursor";
        lumine.notifications.addInfo(status);
        return;
      }
      view.showItem(session, items[0], kind, direction, editor, request);
    } finally {
      view.finishRequest(request, status);
      request.dispose();
    }
  }
}

module.exports = new HierarchyViewPackage();
