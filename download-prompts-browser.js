(function () {
  var SCRIPT_VERSION = "7";

  function sleep(ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  }

  function sanitizeFilename(name) {
    return String(name || "prompt")
      .replace(/[<>:"/\\|?*]/g, "_")
      .replace(/\s+/g, " ")
      .trim();
  }

  function readNameFromRow(row) {
    if (!row) return "";

    var cells = row.querySelectorAll("td");
    if (cells.length > 1) {
      var nameText = cells[1].innerText || cells[1].textContent || "";
      nameText = nameText.replace(/\s+/g, " ").trim();
      nameText = nameText.replace(/view recent history/gi, "").trim();
      if (nameText) return nameText;
    }

    var links = row.querySelectorAll("a");
    for (var i = 0; i < links.length; i++) {
      var linkText = links[i].textContent.trim();
      if (linkText && !/view recent history/i.test(linkText)) return linkText;
    }

    return "";
  }

  function getRowsWithDownload() {
    var rows = document.querySelectorAll("table tbody tr");
    var matched = [];
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].querySelector('picasa-icon-button[data-test-id="download"]')) {
        matched.push(rows[i]);
      }
    }
    return matched;
  }

  function getPromptName(host, index) {
    var name = readNameFromRow(host.closest("tr"));
    if (name) return name;

    var rows = getRowsWithDownload();
    if (rows[index]) {
      name = readNameFromRow(rows[index]);
      if (name) return name;
    }

    return "prompt";
  }

  function buildFilename(displayName, url) {
    var name = sanitizeFilename(displayName);
    if (/\.(wav|mp3|ogg|m4a)$/i.test(name)) return name;

    try {
      var path = new URL(url).pathname;
      var extMatch = path.match(/\.(wav|mp3|ogg|m4a)$/i);
      return name + (extMatch ? extMatch[0] : ".wav");
    } catch (e) {
      return name + ".wav";
    }
  }

  function findDownloadButtons() {
    return Array.prototype.slice.call(
      document.querySelectorAll('picasa-icon-button[data-test-id="download"]')
    );
  }

  function isPromptUrl(url) {
    if (!url) return false;
    url = String(url);
    return url.indexOf("amazon-connect-prompts") !== -1 || url.indexOf("s3.amazonaws.com") !== -1;
  }

  function clickPicasaButton(host) {
    var btn = host.shadowRoot ? host.shadowRoot.querySelector("button") : host;
    if (!btn) return;
    btn.scrollIntoView({ block: "center" });
    btn.click();
  }

  function waitForPromptUrl(clickFn, timeoutMs) {
    return new Promise(function (resolve, reject) {
      var done = false;
      var timer = setTimeout(function () {
        if (!done) {
          cleanup();
          reject(new Error("timeout waiting for S3 URL"));
        }
      }, timeoutMs || 20000);

      function capture(url) {
        if (done || !isPromptUrl(url)) return;
        done = true;
        cleanup();
        resolve(String(url));
      }

      function captureJsonText(text) {
        if (!text || done) return;
        try {
          var json = JSON.parse(text);
          if (json.PromptPresignedUrl) capture(json.PromptPresignedUrl);
          if (json.promptPresignedUrl) capture(json.promptPresignedUrl);
        } catch (e) {
          var match = String(text).match(/https:\/\/[^"\s]+amazon-connect-prompts[^"\s]+/);
          if (match) capture(match[0]);
        }
      }

      var origFetch = window.fetch;
      var origOpen = window.open;
      var origAnchorClick = HTMLAnchorElement.prototype.click;
      var origCreateElement = document.createElement;
      var origXhrOpen = XMLHttpRequest.prototype.open;
      var origXhrSend = XMLHttpRequest.prototype.send;

      function cleanup() {
        clearTimeout(timer);
        window.fetch = origFetch;
        window.open = origOpen;
        HTMLAnchorElement.prototype.click = origAnchorClick;
        document.createElement = origCreateElement;
        XMLHttpRequest.prototype.open = origXhrOpen;
        XMLHttpRequest.prototype.send = origXhrSend;
        document.removeEventListener("click", onDocClick, true);
      }

      window.fetch = function () {
        var args = arguments;
        return origFetch.apply(this, args).then(function (resp) {
          try {
            resp.clone().text().then(captureJsonText);
          } catch (e) {}
          return resp;
        });
      };

      XMLHttpRequest.prototype.open = function (method, url) {
        this._captureUrl = url;
        return origXhrOpen.apply(this, arguments);
      };
      XMLHttpRequest.prototype.send = function () {
        this.addEventListener("load", function () {
          captureJsonText(this.responseText);
        });
        return origXhrSend.apply(this, arguments);
      };

      window.open = function (url) {
        capture(url);
        return null;
      };

      HTMLAnchorElement.prototype.click = function () {
        if (this.href && isPromptUrl(this.href)) {
          capture(this.href);
          return;
        }
        return origAnchorClick.call(this);
      };

      document.createElement = function (tag) {
        var el = origCreateElement.call(document, tag);
        if (String(tag).toLowerCase() === "a") {
          var origSet = Object.getOwnPropertyDescriptor(HTMLAnchorElement.prototype, "href");
          if (origSet && origSet.set) {
            Object.defineProperty(el, "href", {
              configurable: true,
              get: function () {
                return origSet.get.call(el);
              },
              set: function (v) {
                origSet.set.call(el, v);
                capture(v);
              },
            });
          }
        }
        return el;
      };

      function onDocClick(e) {
        var a = e.target && e.target.closest ? e.target.closest("a") : null;
        if (a && a.href && isPromptUrl(a.href)) {
          e.preventDefault();
          e.stopImmediatePropagation();
          capture(a.href);
        }
      }
      document.addEventListener("click", onDocClick, true);

      try {
        clickFn();
      } catch (err) {
        cleanup();
        reject(err);
      }
    });
  }

  async function saveFile(url, displayName) {
    var filename = buildFilename(displayName, url);
    var resp = await fetch(url);
    if (!resp.ok) throw new Error("HTTP " + resp.status);
    var blob = await resp.blob();
    var blobUrl = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = blobUrl;
    a.download = filename;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () {
      URL.revokeObjectURL(blobUrl);
    }, 1000);
    console.log("Saved:", filename);
  }

  async function downloadAllConnectPrompts() {
    var buttons = findDownloadButtons();
    if (!buttons.length) {
      alert("No download buttons found. Use the Connect iframe console context.");
      return;
    }

    console.log("Downloading " + buttons.length + " file(s)...");
    var saved = 0;

    for (var i = 0; i < buttons.length; i++) {
      var host = buttons[i];
      var name = getPromptName(host, i);
      console.log("[" + (i + 1) + "/" + buttons.length + "] " + name);

      try {
        var url = await waitForPromptUrl(function () {
          clickPicasaButton(host);
        }, 20000);
        await saveFile(url, name);
        saved++;
      } catch (err) {
        console.error("Failed:", name, err.message);
      }

      await sleep(1500);
    }

    alert("Saved " + saved + " of " + buttons.length + " file(s).");
  }

  window.downloadAllConnectPrompts = downloadAllConnectPrompts;
  console.log("Connect downloader v" + SCRIPT_VERSION + " ready. Run downloadAllConnectPrompts()");
})();
