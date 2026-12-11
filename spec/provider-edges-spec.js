const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { CompositeDisposable, Disposable } = require("lumine");

beforeEach(() => {
  for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
    if (!jasmine.isSpy(lumine.shell[method])) spyOn(lumine.shell, method).and.resolveTo();
  if (!jasmine.isSpy(lumine.application.openWindow))
    spyOn(lumine.application, "openWindow").and.resolveTo();
});

describe("Hierarchy View independent service edges", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let main, editor, scratch, temporary, leases;
  beforeEach(async () => {
    jasmine.useRealClock();
    if (lumine.packages.isPackageLoaded("hierarchy-view"))
      await lumine.packages.unloadPackage("hierarchy-view");
    temporary = fs.realpathSync.native(os.tmpdir());
    scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(temporary, "hierarchy-edges-")));
    const file = path.join(scratch, "symbol.txt");
    fs.writeFileSync(file, "symbol\n");
    jasmine.attachToDOM(lumine.workspace.getElement());
    editor = await lumine.workspace.open(file);
    main = (await lumine.packages.activatePackage("hierarchy-view")).mainModule;
    leases = [];
  });
  afterEach(async () => {
    for (const lease of leases) lease.dispose();
    if (lumine.packages.isPackageLoaded("hierarchy-view"))
      await lumine.packages.unloadPackage("hierarchy-view");
    editor?.destroy();
    await lumine.fileWatchClient.settlePendingTeardown();
    if (
      path.dirname(fs.realpathSync.native(scratch)) !== temporary ||
      !path.basename(scratch).startsWith("hierarchy-edges-")
    )
      throw new Error("Hierarchy fixture cleanup escaped its private temporary root");
    // Windows can briefly retain delete-pending entries after watcher teardown.
    await fs.promises.rm(scratch, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  });
  function makeProvider(name) {
    const item = {
      name,
      kind: 12,
      uri: pathToFileURL(editor.getPath()).href,
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } },
      selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } },
    };
    const session = {
      supports: () => true,
      request: jasmine.createSpy(name + " prepare").and.resolveTo([item]),
    };
    const service = {
      activeSessionsForEditor: jasmine.createSpy(name + " sessions").and.resolveTo([session]),
    };
    return { service, session };
  }

  function provide(name) {
    const { service, session } = makeProvider(name);
    const lease = lumine.packages.serviceHub.provide("ide", "1.0.0", service);
    leases.push(lease);
    return { service, session, lease };
  }
  async function show(name) {
    await lumine.commands.dispatch(editor.getElement(), "hierarchy-view:incoming-calls");
    expect(main.view?.element.querySelector(".hierarchy-view-name")?.textContent).toBe(name);
  }

  function expectLookup(service) {
    const lookup = service.activeSessionsForEditor;
    expect(lookup).toHaveBeenCalledTimes(1);
    const [target, { signal }] = lookup.calls.mostRecent().args;
    expect(target).toBe(editor);
    expect(signal.aborted).toBeTrue();
  }
  it("restores the earlier live hub when the latest provider withdraws", async () => {
    const older = provide("older");
    const newer = provide("newer");
    newer.lease.dispose();
    await show("older");
    expectLookup(older.service);
    expect(newer.session.request).not.toHaveBeenCalled();
  });
  it("retains the latest hub when an earlier provider withdraws", async () => {
    const older = provide("older");
    const newer = provide("newer");
    older.lease.dispose();
    await show("newer");
    expectLookup(newer.service);
    expect(older.session.request).not.toHaveBeenCalled();
  });
  it("uses the latest hub for an ordinary hierarchy command", async () => {
    const older = provide("older");
    const newer = provide("newer");
    await show("newer");
    expectLookup(newer.service);
    expect(older.session.request).not.toHaveBeenCalled();
  });

  it("routes commands started during IDE provider retirement to the earlier live hub", async () => {
    const older = provide("older");
    const retiring = makeProvider("retiring");
    const hub = lumine.packages.serviceHub;
    const activation = { registrations: new CompositeDisposable() };
    const trigger = "spec.before-hierarchy-provider";
    let duringRetirement;
    leases.push(
      activation.registrations,
      hub.consume(
        trigger,
        "1.0.0",
        () =>
          new Disposable(() => {
            duringRetirement = lumine.commands.dispatch(
              editor.element,
              "hierarchy-view:incoming-calls",
            );
          }),
      ),
    );
    hub.provideForActivation(trigger, { "1.0.0": {} }, activation);
    hub.provideForActivation("ide", { "1.0.0": retiring.service }, activation);

    activation.registrations.dispose();
    await duringRetirement;

    expect(retiring.service.activeSessionsForEditor).not.toHaveBeenCalled();
    expect(older.session.request).toHaveBeenCalledTimes(1);
    expect(main.view.root.item.name).toBe("older");
  });

  it("keeps an existing tree on its preparing hub and aborts its work when that hub retires", async () => {
    const older = provide("older");
    await show("older");
    older.session.request.and.callFake(() => new Promise(() => {}));
    const view = main.view;
    const pending = view.expand(view.root);
    const { signal } = older.session.request.calls.mostRecent().args[2];

    const newer = provide("newer");
    expect(signal.aborted).toBeFalse();
    expect(view.root.item.name).toBe("older");
    expect(newer.session.request).not.toHaveBeenCalled();

    older.lease.dispose();
    expect(signal.aborted).toBeTrue();
    await pending;
    expect(view.root).toBeNull();
    await show("newer");
  });
});
