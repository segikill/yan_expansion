def ensure_worker(ctx, worker, expected):
    probe = ctx.new_page()
    probe.goto(worker.url.replace("background.js", "worker-start.html"))
    assert probe.evaluate("chrome.runtime.getManifest().version") == expected
    assert worker.evaluate("chrome.runtime.getManifest().version") == expected
    if expected != "1.15.4":
        assert worker.evaluate("typeof MapsEnrichmentStore") == "object"
    probe.close()
    return worker
