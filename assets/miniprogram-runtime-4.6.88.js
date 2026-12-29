
(function () {
  "use strict";

  var bundle = window.__ZX_MP_BUNDLE__;
  if (!bundle) throw new Error("MINIPROGRAM_BUNDLE_MISSING");

  var moduleCache = {};
  var pageDefinitionCache = {};
  var pendingPageDefinition = null;
  var pendingComponentDefinition = null;
  var pendingAppDefinition = null;
  var appInstance = null;
  var navigationStack = [];
  var modalStack = [];
  var toastTimer = null;
  var loadingNode = null;
  var currentRoute = "";
  var currentPage = null;
  var currentStylePath = "";
  var pathValues = {};
  var lastNavigationError = null;

  var pageHost = document.getElementById("zx-page-host");
  var nativeHeader = document.getElementById("zx-native-header");
  var nativeTitle = document.getElementById("zx-nav-title");
  var nativeBack = document.getElementById("zx-nav-back");

  function reportError(error, where) {
    var text = String(error && error.stack || error && error.message || error || "未知错误");
    console.error("ZX_APP " + (where || "runtime") + " " + text);
    var existing = document.getElementById("zx-runtime-error");
    if (existing) existing.remove();
    var node = document.createElement("div");
    node.id = "zx-runtime-error";
    node.className = "zx-native-bridge-error";
    node.textContent = "页面执行失败：" + text;
    if (pageHost && pageHost.firstChild) pageHost.insertBefore(node, pageHost.firstChild);
  }

  window.addEventListener("error", function (event) {
    reportError(event.error || event.message, "window-error");
  });
  window.addEventListener("unhandledrejection", function (event) {
    var message = String(event.reason && event.reason.message || event.reason || "");
    if (message.indexOf("CLOUD_BRIDGE_NOT_CONFIGURED") >= 0 || message.indexOf("CLOUD_UNAVAILABLE") >= 0) {
      event.preventDefault();
      return;
    }
    reportError(event.reason, "unhandled-rejection");
  });

  function clone(value) {
    if (value === undefined || value === null) return value;
    return JSON.parse(JSON.stringify(value));
  }

  function setByPath(target, key, value) {
    var parts = String(key).split(".");
    var cursor = target;
    for (var index = 0; index < parts.length - 1; index += 1) {
      var part = parts[index];
      if (!cursor[part] || typeof cursor[part] !== "object") cursor[part] = {};
      cursor = cursor[part];
    }
    cursor[parts[parts.length - 1]] = value;
  }

  function getByPath(target, key) {
    return String(key).split(".").reduce(function (value, part) {
      return value === undefined || value === null ? undefined : value[part];
    }, target);
  }

  function normalizeModuleKey(key) {
    return String(key || "").replace(/\\/g, "/").replace(/^\/+/, "").replace(/\.js$/, "");
  }

  function dirname(key) {
    var parts = normalizeModuleKey(key).split("/");
    parts.pop();
    return parts.join("/");
  }

  function resolveModule(fromKey, request) {
    request = String(request || "");
    if (request.charAt(0) !== ".") return normalizeModuleKey(request);
    var base = dirname(fromKey).split("/");
    request.split("/").forEach(function (part) {
      if (!part || part === ".") return;
      if (part === "..") base.pop();
      else base.push(part);
    });
    return normalizeModuleKey(base.join("/"));
  }

  function requireModule(key, fromKey) {
    var normalized = normalizeModuleKey(key);
    if (!Object.prototype.hasOwnProperty.call(bundle.modules, normalized + ".js")) {
      var source = bundle.modules[normalized + ".js"];
      if (!source) throw new Error("模块不存在：" + normalized + "（来自 " + fromKey + "）");
    }
    if (moduleCache[normalized]) return moduleCache[normalized].exports;
    var module = { exports: {} };
    moduleCache[normalized] = module;
    var code = bundle.modules[normalized + ".js"];
    var localRequire = function (request) {
      return requireModule(resolveModule(normalized + ".js", request), normalized + ".js");
    };
    try {
      var factory = new Function("require", "module", "exports", code + "\n//# sourceURL=" + normalized + ".js");
      factory(localRequire, module, module.exports);
      return module.exports;
    } catch (error) {
      delete moduleCache[normalized];
      throw error;
    }
  }

  function formatExpressionError(expression, error) {
    return new Error("模板表达式执行失败：" + expression + "；" + String(error && error.message || error));
  }

  var expressionCache = {};
  var safeExpressionCache = {};
  function safeTemplateExpression(source) {
    return String(source || "").replace(
      /\b([A-Za-z_$][\w$]*)((?:\s*\??\.[A-Za-z_$][\w$]*|\s*\[[^\]]+\])+)/g,
      function (_, root, rest) {
        var safeRest = rest
          .replace(/\s*\.\s*([A-Za-z_$][\w$]*)/g, "?.$1")
          .replace(/\s*\[([^\]]+)\]/g, "?.[$1]");
        return root + safeRest;
      }
    );
  }
  function evaluateExpression(expression, scope) {
    var source = String(expression || "").trim();
    if (!source) return "";
    try {
      var evaluator = expressionCache[source];
      if (!evaluator) {
        evaluator = new Function(
          "scope",
          "with(scope){return (" + source + ")}"
        );
        expressionCache[source] = evaluator;
      }
      return evaluator(scope);
    } catch (error) {
      try {
        var safeSource = safeTemplateExpression(source);
        var safeEvaluator = safeExpressionCache[source];
        if (!safeEvaluator) {
          safeEvaluator = new Function(
            "scope",
            "with(scope){return (" + safeSource + ")}"
          );
          safeExpressionCache[source] = safeEvaluator;
        }
        return safeEvaluator(scope);
      } catch (safeError) {
        throw formatExpressionError(source, safeError);
      }
    }
  }

  function interpolate(value, scope) {
    if (value === undefined || value === null) return "";
    var text = String(value);
    var exact = text.match(/^\s*\{\{([\s\S]+)\}\}\s*$/);
    if (exact && exact[1].indexOf("{{") < 0) return evaluateExpression(exact[1], scope);
    return text.replace(/\{\{([\s\S]+?)\}\}/g, function (_, expression) {
      var result = evaluateExpression(expression, scope);
      if (result === undefined || result === null) return "";
      if (typeof result === "object") return JSON.stringify(result);
      return String(result);
    });
  }

  function stringValue(value) {
    if (value === undefined || value === null || value === false) return "";
    if (value === true) return "true";
    if (typeof value === "object") return JSON.stringify(value);
    return String(value);
  }

  function parseAttributeText(source) {
    var attributes = {};
    var index = 0;
    while (index < source.length) {
      while (index < source.length && /\s/.test(source.charAt(index))) index += 1;
      if (index >= source.length || source.charAt(index) === "/") break;
      var nameStart = index;
      while (index < source.length && !/[\s=/>]/.test(source.charAt(index))) index += 1;
      var name = source.slice(nameStart, index);
      while (index < source.length && /\s/.test(source.charAt(index))) index += 1;
      var value = "";
      if (source.charAt(index) === "=") {
        index += 1;
        while (index < source.length && /\s/.test(source.charAt(index))) index += 1;
        var quote = source.charAt(index);
        if (quote === '"' || quote === "'") {
          index += 1;
          var valueStart = index;
          while (index < source.length && source.charAt(index) !== quote) index += 1;
          value = source.slice(valueStart, index);
          index += 1;
        } else {
          var unquotedStart = index;
          while (index < source.length && !/[\s>]/.test(source.charAt(index))) index += 1;
          value = source.slice(unquotedStart, index);
        }
      } else {
        value = true;
      }
      if (name) attributes[name] = value;
    }
    return attributes;
  }

  var markupCache = {};
  function parseMarkup(source) {
    if (markupCache[source]) return markupCache[source];
    var cleaned = String(source || "")
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<template\s+name=(["'])([\s\S]*?)\1\s*>/g, '<zx-template data-name="$2">')
      .replace(/<\/template>/g, "</zx-template>");
    var root = { type: "root", children: [] };
    var stack = [root];
    var cursor = 0;
    while (cursor < cleaned.length) {
      var open = cleaned.indexOf("<", cursor);
      if (open < 0) {
        if (cursor < cleaned.length) pushText(stack[stack.length - 1], cleaned.slice(cursor));
        break;
      }
      if (open > cursor) pushText(stack[stack.length - 1], cleaned.slice(cursor, open));
      var close = open + 1;
      var quote = "";
      while (close < cleaned.length) {
        var character = cleaned.charAt(close);
        if (quote) {
          if (character === quote) quote = "";
        } else if (character === '"' || character === "'") {
          quote = character;
        } else if (character === ">") {
          break;
        }
        close += 1;
      }
      if (close >= cleaned.length) {
        pushText(stack[stack.length - 1], cleaned.slice(open));
        break;
      }
      var raw = cleaned.slice(open + 1, close).trim();
      cursor = close + 1;
      if (!raw || raw.charAt(0) === "!") continue;
      if (raw.charAt(0) === "/") {
        var closingName = raw.slice(1).trim();
        for (var stackIndex = stack.length - 1; stackIndex > 0; stackIndex -= 1) {
          if (stack[stackIndex].tag === closingName) {
            stack.length = stackIndex;
            break;
          }
        }
        continue;
      }
      var selfClosing = /\/\s*$/.test(raw);
      var normalizedRaw = selfClosing ? raw.replace(/\/\s*$/, "").trim() : raw;
      var nameEnd = normalizedRaw.search(/\s/);
      var tag = (nameEnd < 0 ? normalizedRaw : normalizedRaw.slice(0, nameEnd)).toLowerCase();
      if (!tag) continue;
      var attrSource = nameEnd < 0 ? "" : normalizedRaw.slice(nameEnd);
      var node = { type: "element", tag: tag, attributes: parseAttributeText(attrSource), children: [] };
      stack[stack.length - 1].children.push(node);
      if (!selfClosing && !["input", "img", "br", "hr"].includes(tag)) stack.push(node);
    }
    markupCache[source] = root.children;
    return root.children;
  }

  function pushText(parent, text) {
    if (!text) return;
    parent.children.push({ type: "text", text: text });
  }

  function templateDataScope(attributes, scope) {
    var expression = String(attributes.data || "").trim();
    var exact = expression.match(/^\{\{([\s\S]+)\}\}$/);
    if (exact) {
      var source = exact[1].trim();
      if (source.indexOf("...") === 0) {
        var spread = evaluateExpression(source.slice(3), scope);
        return Object.assign({}, spread || {});
      }
      var result = evaluateExpression(source, scope);
      return result && typeof result === "object" ? result : {};
    }
    return scope;
  }

  function findTemplateNode(nodes, name) {
    for (var index = 0; index < nodes.length; index += 1) {
      var node = nodes[index];
      if (node.type === "element" && node.tag === "zx-template" &&
          node.attributes && node.attributes["data-name"] === name) return node;
      if (node.children && node.children.length) {
        var found = findTemplateNode(node.children, name);
        if (found) return found;
      }
    }
    return null;
  }

  function resolveAsset(value, templateKey) {
    var text = String(value || "");
    if (/^\/(?:assets|packages|pages)\//.test(text)) return text.slice(1);
    if (/^\.{1,2}\//.test(text) && templateKey) {
      var parts = String(templateKey).split("/");
      parts.pop();
      text.split("/").forEach(function (part) {
        if (!part || part === ".") return;
        if (part === "..") parts.pop();
        else parts.push(part);
      });
      return parts.join("/");
    }
    return text;
  }

  function isTruthy(value) {
    return Boolean(value);
  }

  function eventOwner(environment) {
    return environment.component || environment.page;
  }

  function objectFromDataset(element, attributes, scope) {
    var dataset = {};
    Object.keys(attributes).forEach(function (name) {
      if (/^data-/.test(name)) {
        var key = name.slice(5).replace(/-([a-z])/g, function (_, letter) { return letter.toUpperCase(); });
        dataset[key] = interpolate(attributes[name], scope);
      }
    });
    return dataset;
  }

  function eventDetailFor(name, element, attributes, scope, domEvent) {
    if (name === "input" || name === "change" || name === "blur" || name === "confirm") {
      if (element.tagName.toLowerCase() === "checkbox-group") {
        var values = Array.from(element.querySelectorAll("input[type=checkbox]:checked")).map(function (input) {
          return input.value;
        });
        if (!values.length && domEvent && domEvent.target && domEvent.target.type === "checkbox" && domEvent.target.checked) {
          values.push(domEvent.target.value);
        }
        return { value: values };
      }
      if (element.tagName.toLowerCase() === "slider") return { value: Number(element.value) };
      return { value: element.value === undefined ? "" : element.value };
    }
    if (name === "getphonenumber") return { code: "APP_BRIDGE_PHONE_AUTH_REQUIRED" };
    if (name === "chooseavatar") return { avatarUrl: "" };
    if (name === "agreeprivacyauthorization") return { errMsg: "agreePrivacyAuthorization:ok" };
    return {};
  }

  function callHandler(owner, handlerName, event) {
    if (!owner || !handlerName) return;
    var handler = owner[handlerName];
    if (typeof handler !== "function") {
      console.warn("ZX_APP handler-missing", handlerName, owner.__kind, owner.route);
      return;
    }
    try {
      handler.call(owner, event);
    } catch (error) {
      reportError(error, "handler:" + handlerName);
    }
  }

  function bindEvent(element, rawName, handlerName, owner, scope, attributes, stopPropagation) {
    var eventName = rawName.replace(/^bind:?/, "").replace(/^catch:?/, "").toLowerCase();
    var domName = ({
      tap: "click",
      touchstart: "touchstart",
      touchmove: "touchmove",
      touchend: "touchend",
      touchcancel: "touchcancel",
      input: "input",
      change: "change",
      blur: "blur",
      focus: "focus",
      confirm: "keydown",
      play: "play",
      pause: "pause",
      ended: "ended",
      timeupdate: "timeupdate",
      loadedmetadata: "loadedmetadata",
      error: "error",
      statechange: "statechange",
      getphonenumber: "click",
      chooseavatar: "click",
      agreeprivacyauthorization: "click"
    })[eventName] || eventName;
    if (!domName) return;
    element.addEventListener(domName, function (domEvent) {
      if (eventName === "confirm" && domEvent.key !== "Enter") return;
      if (stopPropagation) domEvent.stopPropagation();
      var currentTarget = {
        id: element.id || "",
        dataset: objectFromDataset(element, attributes, scope)
      };
      var dispatch = function () {
        var event = {
        type: eventName,
        detail: eventDetailFor(eventName, element, attributes, scope, domEvent),
        currentTarget: currentTarget,
        target: currentTarget,
        touches: domEvent.touches,
        changedTouches: domEvent.changedTouches,
        originalEvent: domEvent
      };
      if (eventName === "statechange") {
        event.detail = { state: element.paused ? "pause" : "play" };
      }
      callHandler(owner, handlerName, event);
      };
      if (eventName === "change" && element.tagName.toLowerCase() === "checkbox-group") {
        setTimeout(dispatch, 0);
      } else {
        dispatch();
      }
    });
  }

  function applyCommonElementAttributes(element, node, scope, environment) {
    var attributes = node.attributes;
    Object.keys(attributes).forEach(function (name) {
      if (name === "wx:if" || name === "wx:elif" || name === "wx:else" || name === "wx:for" ||
          name === "wx:for-item" || name === "wx:for-index" || name === "wx:key" ||
          name === "wx:key" || name === "class" || name === "style") return;
      if (/^data-/.test(name)) {
        element.setAttribute(name, stringValue(interpolate(attributes[name], scope)));
        return;
      }
      if (/^(bind|catch):?/.test(name)) {
        var handlerName = attributes[name];
        if (typeof handlerName === "string" && handlerName) {
          bindEvent(
            element,
            name,
            handlerName,
            eventOwner(environment),
            scope,
            attributes,
            /^catch/.test(name)
          );
        }
        return;
      }
      if (name.indexOf(":") >= 0) {
        var eventMatch = name.match(/^(bind|catch):(.+)$/);
        if (eventMatch && attributes[name]) {
          bindEvent(
            element,
            name,
            attributes[name],
            eventOwner(environment),
            scope,
            attributes,
            eventMatch[1] === "catch"
          );
        }
        return;
      }
      var value = interpolate(attributes[name], scope);
      var tag = element.tagName.toLowerCase();
      if (name === "class") return;
      if (name === "style") {
        element.setAttribute("style", stringValue(value));
      } else if (name === "value" && (tag === "input" || tag === "textarea")) {
        var inputValue = stringValue(value);
        if (element.value !== inputValue) element.value = inputValue;
      } else if (name === "checked" && tag === "input") {
        element.checked = isTruthy(value);
      } else if (name === "disabled") {
        element.disabled = isTruthy(value);
      } else if (name === "src" && tag === "image") {
        var image = element.querySelector("img");
        if (image) image.src = resolveAsset(value, environment.templateKey);
      } else if (name === "src" && ["video", "audio"].includes(tag)) {
        element.setAttribute("src", resolveAsset(value, environment.templateKey));
      } else if (name === "mode") {
        element.setAttribute("data-mode", value);
        var childImage = element.querySelector("img");
        if (childImage) childImage.style.objectFit = value === "aspectFit" ? "contain" : value === "widthFix" ? "contain" : "cover";
      } else if (name === "scroll-x" || name === "scroll-y" || name === "auto-height" || name === "show-progress" ||
                 name === "autoplay" || name === "loop" || name === "muted" || name === "controls") {
        if (isTruthy(value)) element.setAttribute(name, "");
      } else if (name === "type" && tag === "input") {
        var inputType = String(value);
        element.type = inputType === "number" || inputType === "digit" ? "number" : inputType === "password" ? "password" : "text";
      } else {
        element.setAttribute(name, stringValue(value));
      }
    });
    var cls = interpolate(attributes.class || "", scope);
    if (cls) element.className = stringValue(cls);
    if (attributes.style) element.setAttribute("style", stringValue(interpolate(attributes.style, scope)));
    if (node.tag === "image") {
      var img = document.createElement("img");
      img.alt = stringValue(interpolate(attributes.alt || "", scope));
      img.src = resolveAsset(
        interpolate(attributes.src || "", scope),
        environment.templateKey
      );
      element.appendChild(img);
    }
    if (node.tag === "video") {
      element.controls = true;
      if (attributes.autoplay && isTruthy(interpolate(attributes.autoplay, scope))) element.autoplay = true;
      if (attributes.loop && isTruthy(interpolate(attributes.loop, scope))) element.loop = true;
      if (attributes.muted && isTruthy(interpolate(attributes.muted, scope))) element.muted = true;
    }
  }

  function componentRegistry(environment) {
    var registry = {};
    if (bundle.appConfig.usingComponents) Object.assign(registry, bundle.appConfig.usingComponents);
    var configKey = environment.component
      ? environment.component.templateKey
      : currentRoute + ".json";
    var pageConfig = bundle.json[configKey] || {};
    if (pageConfig.usingComponents) Object.assign(registry, pageConfig.usingComponents);
    if (environment.component && environment.component.definition && environment.component.definition.usingComponents) {
      Object.assign(registry, environment.component.definition.usingComponents);
    }
    return registry;
  }

  function normalizeComponentPath(componentPath) {
    return String(componentPath || "").replace(/^\//, "");
  }

  function propDefault(definition, name) {
    var property = definition.properties && definition.properties[name];
    if (property && typeof property === "object" && Object.prototype.hasOwnProperty.call(property, "value")) {
      return clone(property.value);
    }
    return property ? "" : undefined;
  }

  function coerceProperty(definition, name, value) {
    var property = definition.properties && definition.properties[name];
    var type = property && (property.type || property);
    if (value === "" && propDefault(definition, name) !== undefined) value = propDefault(definition, name);
    if (type === Boolean) return Boolean(value);
    if (type === Number) return Number(value) || 0;
    if (type === String) return String(value === undefined || value === null ? "" : value);
    return value;
  }

  function ComponentInstance(componentPath, attributes, scope, parentEnvironment, slotNodes) {
    this.__kind = "component";
    this.path = componentPath;
    this.templateKey = componentPath + ".wxml";
    this.definition = loadComponentDefinition(componentPath);
    this.data = clone(this.definition.data || {});
    this.properties = {};
    this.parentEnvironment = parentEnvironment;
    this.slotNodes = slotNodes || [];
    this.slotScope = scope;
    this._attached = false;
    this._host = null;
    this.installMethods();
    this.updateProperties(attributes, scope, true);
  }

  ComponentInstance.prototype.installMethods = function () {
    var self = this;
    var definition = this.definition || {};
    Object.keys(definition).forEach(function (key) {
      if (["data", "properties", "observers", "lifetimes", "pageLifetimes", "methods"].includes(key)) return;
      if (typeof definition[key] === "function") self[key] = definition[key];
    });
    Object.keys(definition.methods || {}).forEach(function (key) {
      self[key] = definition.methods[key];
    });
    Object.keys(definition.properties || {}).forEach(function (name) {
      if (!(name in self.properties)) {
        var value = propDefault(definition, name);
        self.properties[name] = value;
        self.data[name] = value;
      }
    });
    Object.assign(this, definition.options || {});
  };

  ComponentInstance.prototype.updateProperties = function (attributes, scope, initial) {
    var self = this;
    var changed = {};
    var definition = this.definition || {};
    Object.keys(attributes).forEach(function (name) {
      if (/^(bind|catch):?/.test(name) || /^data-/.test(name) || ["class", "style", "id"].includes(name)) return;
      var normalizedName = name.replace(/-([a-z])/g, function (_, letter) { return letter.toUpperCase(); });
      var value = interpolate(attributes[name], scope);
      value = coerceProperty(definition, normalizedName, value);
      if (self.properties[normalizedName] !== value) changed[normalizedName] = true;
      self.properties[normalizedName] = value;
      self.data[normalizedName] = value;
    });
    var observerMap = definition.observers || {};
    Object.keys(observerMap).forEach(function (keys) {
      var fields = keys.split(",").map(function (key) { return key.trim(); });
      if (initial || fields.some(function (key) { return changed[key]; })) {
        try {
          observerMap[keys].apply(self, fields.map(function (key) { return self.data[key]; }));
        } catch (error) {
          reportError(error, "component-observer:" + self.path);
        }
      }
    });
  };

  function editableElement(root) {
    var active = document.activeElement;
    if (!active || !root || !root.contains(active)) return null;
    return ["input", "textarea", "select"].includes(String(active.tagName || "").toLowerCase())
      ? active
      : null;
  }

  function captureEditableState(root) {
    var element = editableElement(root);
    if (!element) return null;
    var sameTag = Array.from(root.querySelectorAll(String(element.tagName || "").toLowerCase()));
    return {
      tagName: String(element.tagName || "").toLowerCase(),
      id: element.id || "",
      field: element.getAttribute("data-field") || "",
      index: sameTag.indexOf(element),
      selectionStart: typeof element.selectionStart === "number" ? element.selectionStart : null,
      selectionEnd: typeof element.selectionEnd === "number" ? element.selectionEnd : null
    };
  }

  function restoreEditableState(root, snapshot) {
    if (!root || !snapshot) return;
    var element = null;
    if (snapshot.id) {
      try { element = root.querySelector("#" + CSS.escape(snapshot.id)); } catch (error) {}
    }
    if (!element && snapshot.field) {
      try {
        element = root.querySelector(
          snapshot.tagName + '[data-field="' + String(snapshot.field).replace(/"/g, '\\"') + '"]'
        );
      } catch (error) {}
    }
    if (!element) {
      var sameTag = Array.from(root.querySelectorAll(snapshot.tagName));
      element = sameTag[Math.max(0, Math.min(sameTag.length - 1, Number(snapshot.index) || 0))] || null;
    }
    if (!element || typeof element.focus !== "function") return;
    try {
      element.focus({ preventScroll: true });
      if (snapshot.selectionStart !== null) {
        element.setSelectionRange(snapshot.selectionStart, snapshot.selectionEnd);
      }
    } catch (error) {
      try { element.focus(); } catch (ignored) {}
    }
  }

  function isDirectEditableValuePatch(root, patch) {
    var element = editableElement(root);
    if (!element) return false;
    var field = element.getAttribute("data-field") || "";
    var keys = Object.keys(patch || {});
    return Boolean(
      field &&
      keys.length === 1 &&
      keys[0] === field &&
      String(patch[field] === undefined ? "" : patch[field]) === String(element.value || "")
    );
  }

  ComponentInstance.prototype.setData = function (patch, callback) {
    Object.keys(patch || {}).forEach(function (key) {
      setByPath(this.data, key, clone(patch[key]));
    }, this);
    if (!isDirectEditableValuePatch(this._host, patch)) this.render();
    if (typeof callback === "function") setTimeout(callback, 0);
  };

  ComponentInstance.prototype.triggerEvent = function (name, detail) {
    var parent = this.parentEnvironment && (this.parentEnvironment.component || this.parentEnvironment.page);
    if (!parent) return;
    var listeners = parent.__componentListeners && parent.__componentListeners[this.slotKey];
    if (!listeners) return;
    Object.keys(listeners).forEach(function (eventName) {
      if (eventName === name) callHandler(parent, listeners[eventName], {
        type: name,
        detail: detail || {},
        currentTarget: { dataset: {} },
        target: { dataset: {} }
      });
    });
  };

  ComponentInstance.prototype.attach = function (host) {
    this._host = host;
    if (!this._attached) {
      this._attached = true;
      var attached = this.definition.lifetimes && this.definition.lifetimes.attached;
      if (attached) {
        try { attached.call(this); } catch (error) { reportError(error, "component-attached:" + this.path); }
      }
    }
  };

  ComponentInstance.prototype.render = function () {
    if (!this._host) return;
    var style = bundle.wxss[this.path + ".wxss"] || "";
    ensureComponentStyle(this.path, style);
    var editableState = captureEditableState(this._host);
    this._host.innerHTML = "";
    var environment = {
      page: this.parentEnvironment.page,
      component: this,
      scope: this.data,
      slotProvider: this,
      templateKey: this.templateKey
    };
    var nodes = parseMarkup(bundle.wxml[this.templateKey] || "");
    var fragment = renderNodes(nodes, this.data, environment);
    this._host.appendChild(fragment);
    restoreEditableState(this._host, editableState);
  };

  function loadComponentDefinition(componentPath) {
    var cacheKey = "component:" + componentPath;
    if (moduleCache[cacheKey] && moduleCache[cacheKey].definition) return moduleCache[cacheKey].definition;
    pendingComponentDefinition = null;
    requireModule(componentPath + ".js", "runtime");
    var definition = pendingComponentDefinition;
    pendingComponentDefinition = null;
    if (!definition) throw new Error("组件未注册：" + componentPath);
    definition.__componentPath = componentPath;
    moduleCache[cacheKey] = { definition: definition, exports: definition };
    return definition;
  }

  function mountComponent(host, componentPath, attributes, scope, environment, slotNodes, slotKey) {
    var cache = environment.page.__components || (environment.page.__components = {});
    var instance = cache[slotKey];
    if (!instance || instance.path !== componentPath) {
      instance = new ComponentInstance(componentPath, attributes, scope, environment, slotNodes);
      instance.slotKey = slotKey;
      cache[slotKey] = instance;
      registerComponentListeners(host, attributes, instance);
    } else {
      instance.updateProperties(attributes, scope, false);
      instance.parentEnvironment = environment;
      instance.slotNodes = slotNodes;
      instance.slotScope = scope;
    }
    host.innerHTML = "";
    instance.attach(host);
    instance.render();
    var pageShow = instance.definition.pageLifetimes && instance.definition.pageLifetimes.show;
    if (pageShow && !instance.__pageShowCalled) {
      instance.__pageShowCalled = true;
      try { pageShow.call(instance); } catch (error) { reportError(error, "component-page-show:" + componentPath); }
    }
    return host;
  }

  function registerComponentListeners(host, attributes, instance) {
    var page = instance.parentEnvironment.page;
    if (!page.__componentListeners) page.__componentListeners = {};
    var listeners = {};
    Object.keys(attributes).forEach(function (name) {
      var match = name.match(/^(bind|catch):(.+)$/);
      if (match) listeners[match[2]] = attributes[name];
    });
    page.__componentListeners[instance.slotKey] = listeners;
  }

  function elementForTag(tag) {
    if (tag === "block") return null;
    if (tag === "template" || tag === "zx-template") return null;
    if (tag === "checkbox") {
      var checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      return checkbox;
    }
    return document.createElement(tag);
  }

  function renderNodes(nodes, scope, environment) {
    var fragment = document.createDocumentFragment();
    var chainState = null;
    for (var index = 0; index < nodes.length; index += 1) {
      var node = nodes[index];
      if (node.type === "text") {
        if (!String(node.text || "").trim()) continue;
        var value = interpolate(node.text, scope);
        if (value !== "" && value !== undefined && value !== null) fragment.appendChild(document.createTextNode(stringValue(value)));
        chainState = null;
        continue;
      }
      var attrs = node.attributes || {};
      if (Object.prototype.hasOwnProperty.call(attrs, "wx:if")) {
        chainState = { matched: isTruthy(interpolate(attrs["wx:if"], scope)) };
        if (!chainState.matched) continue;
      } else if (Object.prototype.hasOwnProperty.call(attrs, "wx:elif")) {
        if (!chainState || chainState.matched) continue;
        chainState.matched = isTruthy(interpolate(attrs["wx:elif"], scope));
        if (!chainState.matched) continue;
      } else if (Object.prototype.hasOwnProperty.call(attrs, "wx:else")) {
        if (!chainState || chainState.matched) continue;
        chainState.matched = true;
      } else {
        chainState = null;
      }
      if (attrs["wx:for"] !== undefined) {
        var items = interpolate(attrs["wx:for"], scope);
        if (items === undefined || items === null) items = [];
        if (!Array.isArray(items) && typeof items === "object") {
          items = Object.keys(items).map(function (key) { return { key: key, value: items[key] }; });
        }
        if (!Array.isArray(items)) items = [];
        var itemName = attrs["wx:for-item"] || "item";
        var indexName = attrs["wx:for-index"] || "index";
        items.forEach(function (item, itemIndex) {
          var childScope = Object.create(scope);
          childScope[itemName] = item;
          childScope[indexName] = itemIndex;
          var clonedNode = { type: "element", tag: node.tag, attributes: Object.assign({}, attrs), children: node.children };
          delete clonedNode.attributes["wx:for"];
          delete clonedNode.attributes["wx:for-item"];
          delete clonedNode.attributes["wx:for-index"];
          delete clonedNode.attributes["wx:key"];
          renderElement(clonedNode, childScope, environment, fragment, index + ":" + itemIndex);
        });
        chainState = null;
        continue;
      }
      renderElement(node, scope, environment, fragment, String(index));
    }
    return fragment;
  }

  function renderElement(node, scope, environment, parent, slotKey) {
    var attrs = node.attributes || {};
    var registry = componentRegistry(environment);
    if (node.tag === "import" || node.tag === "include") return;
    if (node.tag === "template" && attrs.is) {
      var templateName = interpolate(attrs.is, scope);
      var allTemplates = parseMarkup(bundle.wxml["templates/bottom-nav.wxml"] || "");
      var templateNode = findTemplateNode(allTemplates, templateName);
      if (templateNode) {
        var templateScope = templateDataScope(attrs, scope);
        parent.appendChild(renderNodes(templateNode.children, templateScope, environment));
      }
      return;
    }
    if (node.tag === "slot") {
      var provider = environment.slotProvider;
      if (provider && provider.slotNodes) {
        parent.appendChild(renderNodes(provider.slotNodes, provider.slotScope || scope, provider.parentEnvironment || environment));
      }
      return;
    }
    if (registry[node.tag]) {
      var host = document.createElement(node.tag);
      var childTemplate = document.createElement("template");
      childTemplate.innerHTML = "";
      var slotNodes = [];
      var slotEnvironment = environment;
      slotNodes = node.children;
      host.dataset.component = registry[node.tag];
      parent.appendChild(host);
      mountComponent(host, normalizeComponentPath(registry[node.tag]), attrs, scope, environment, slotNodes, slotKey + ":" + node.tag);
      return;
    }
    if (node.tag === "block") {
      parent.appendChild(renderNodes(node.children, scope, environment));
      return;
    }
    if (node.tag === "zx-template") return;
    var element = elementForTag(node.tag);
    if (!element) return;
    element.setAttribute("data-zx-tag", node.tag);
    applyCommonElementAttributes(element, node, scope, environment);
    if (node.tag === "checkbox") {
      var checkboxValue = attrs.value === undefined ? "on" : stringValue(interpolate(attrs.value, scope));
      element.value = checkboxValue;
      element.checked = isTruthy(interpolate(attrs.checked || "", scope));
    }
    if (node.tag === "input") {
      var requestedInputType = stringValue(interpolate(attrs.type || "text", scope));
      var passwordInput = attrs.password !== undefined &&
        isTruthy(interpolate(attrs.password, scope));
      element.type = passwordInput
        ? "password"
        : requestedInputType === "number"
          ? "number"
          : requestedInputType === "digit"
            ? "tel"
            : requestedInputType || "text";
      if (requestedInputType === "number" || requestedInputType === "digit") {
        element.inputMode = "numeric";
      }
    }
    if (node.tag === "picker") {
      element.style.cursor = "pointer";
      element.addEventListener("click", function () {
        showPickerForNode(element, attrs, scope, environment);
      });
    }
    if (node.tag === "movable-view") {
      enableMovable(element, attrs, scope);
    }
    if (node.tag === "camera") {
      enableCameraElement(element);
    }
    if (node.tag === "scroll-view") {
      element.style.overflowX = attrs["scroll-x"] !== undefined ? "auto" : element.style.overflowX;
      element.style.overflowY = attrs["scroll-y"] !== undefined ? "auto" : element.style.overflowY;
    }
    if (!["input", "textarea", "video", "audio", "canvas"].includes(node.tag)) {
      element.appendChild(renderNodes(node.children, scope, environment));
    } else if (node.tag === "textarea") {
      var initialText = stringValue(interpolate(attrs.value || "", scope));
      if (element.value !== initialText) element.value = initialText;
    }
    parent.appendChild(element);
  }

  function enableMovable(element, attrs, scope) {
    var direction = attrs.direction || "all";
    var x = Number(interpolate(attrs.x || 0, scope)) || 0;
    var y = Number(interpolate(attrs.y || 0, scope)) || 0;
    element.style.left = x + "px";
    element.style.top = y + "px";
    var dragging = null;
    element.addEventListener("touchstart", function (event) {
      var touch = event.touches && event.touches[0];
      if (!touch) return;
      dragging = { x: touch.clientX, y: touch.clientY, left: x, top: y };
    });
    element.addEventListener("touchmove", function (event) {
      if (!dragging) return;
      var touch = event.touches && event.touches[0];
      if (!touch) return;
      if (direction !== "vertical") x = Math.max(0, dragging.left + touch.clientX - dragging.x);
      if (direction !== "horizontal") y = Math.max(0, dragging.top + touch.clientY - dragging.y);
      element.style.left = x + "px";
      element.style.top = y + "px";
      event.preventDefault();
    }, { passive: false });
    element.addEventListener("touchend", function () { dragging = null; });
  }

  function enableCameraElement(element) {
    var video = document.createElement("video");
    video.autoplay = true;
    video.muted = true;
    video.playsInline = true;
    video.setAttribute("playsinline", "");
    video.style.width = "100%";
    video.style.height = "100%";
    video.style.objectFit = "cover";
    element.appendChild(video);
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return;
    navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: "environment" } }
    }).then(function (stream) {
      video.srcObject = stream;
      window.__zxActiveCamera = { stream: stream, video: video };
      video.play().catch(function () {});
    }).catch(function (error) {
      var hint = document.createElement("div");
      hint.textContent = "允许相机权限后即可拍摄";
      hint.style.cssText = "padding:24px;text-align:center;color:#756b5f;font-size:14px";
      element.appendChild(hint);
      console.warn("ZX_APP camera permission", error && error.message);
    });
  }

  function showPickerForNode(element, attrs, scope, environment) {
    var rangeValue = interpolate(attrs.range || "", scope);
    var range = Array.isArray(rangeValue) ? rangeValue : [];
    var key = interpolate(attrs["range-key"] || "", scope);
    var options = range.map(function (item) {
      return key && item && typeof item === "object" ? item[key] : item;
    });
    if (!options.length) {
      var customOptions = Array.from(element.querySelectorAll("picker-view-column")).map(function (column) {
        return column.textContent.trim();
      }).filter(Boolean);
      options = customOptions.length ? customOptions : ["暂无可选项"];
    }
    wx.showActionSheet({
      itemList: options.map(String),
      success: function (result) {
        var changeName = attrs.bindchange || attrs["bind:change"] || "";
        callHandler(eventOwner(environment), changeName, {
          type: "change",
          detail: { value: result.tapIndex },
          currentTarget: { dataset: objectFromDataset(element, attrs, scope) }
        });
      }
    });
  }

  function PageInstance(route, definition, options) {
    this.__kind = "page";
    this.route = route;
    this.definition = definition;
    this.options = options || {};
    this.data = clone(definition.data || {});
    this.__components = {};
    this.__componentListeners = {};
    this._destroyed = false;
    this._visible = false;
    Object.keys(definition).forEach(function (key) {
      if (key !== "data" && typeof definition[key] === "function") this[key] = definition[key];
    }, this);
    var self = this;
    this.setData = function (patch, callback) { PageInstance.prototype.setData.call(self, patch, callback); };
  }

  PageInstance.prototype.setData = function (patch, callback) {
    if (this._destroyed) return;
    Object.keys(patch || {}).forEach(function (key) {
      setByPath(this.data, key, clone(patch[key]));
    }, this);
    if (!isDirectEditableValuePatch(pageHost, patch)) this.__zxRenderPage();
    if (typeof callback === "function") setTimeout(callback, 0);
  };

  PageInstance.prototype.__zxRenderPage = function () {
    if (!pageHost || this._destroyed || !this._visible || currentPage !== this) return;
    var scrollTop = pageHost.scrollTop;
    var editableState = captureEditableState(pageHost);
    pageHost.innerHTML = "";
    var pageElement = document.createElement("page");
    pageElement.className = "zx-page";
    pageElement.dataset.route = this.route;
    var environment = {
      page: this,
      component: null,
      slotProvider: null,
      templateKey: this.route + ".wxml"
    };
    var nodes = parseMarkup(bundle.wxml[this.route + ".wxml"] || "");
    pageElement.appendChild(renderNodes(nodes, this.data, environment));
    pageHost.appendChild(pageElement);
    pageHost.scrollTop = scrollTop;
    restoreEditableState(pageHost, editableState);
  };

  PageInstance.prototype.getOpenerEventChannel = function () {
    return { emit: function () {}, on: function () {} };
  };

  PageInstance.prototype.selectComponent = function (selector) {
    var node = pageHost.querySelector(selector);
    if (!node) return null;
    return Object.values(this.__components).find(function (component) { return component._host === node; }) || null;
  };

  function loadPageDefinition(route) {
    if (pageDefinitionCache[route]) return pageDefinitionCache[route];
    pendingPageDefinition = null;
    requireModule(route + ".js", "runtime");
    var definition = pendingPageDefinition;
    pendingPageDefinition = null;
    if (!definition) throw new Error("页面未注册：" + route);
    pageDefinitionCache[route] = definition;
    return definition;
  }

  function parseQuery(url) {
    var value = String(url || "");
    var question = value.indexOf("?");
    var pathPart = question < 0 ? value : value.slice(0, question);
    var query = {};
    if (question >= 0) {
      value.slice(question + 1).split("&").forEach(function (part) {
        if (!part) return;
        var pair = part.split("=");
        query[decodeURIComponent(pair[0] || "")] = decodeURIComponent((pair.slice(1).join("=") || "").replace(/\+/g, " "));
      });
    }
    var route = pathPart.replace(/^\/+/, "");
    if (!route) route = "pages/index/index";
    return { route: route, query: query };
  }

  function pageTitle(route) {
    var config = bundle.json[route + ".json"] || {};
    return config.navigationBarTitleText || bundle.appConfig.window.navigationBarTitleText || "众需生活";
  }

  function updateHeader(route) {
    var config = bundle.json[route + ".json"] || {};
    var custom = config.navigationStyle === "custom";
    nativeHeader.classList.toggle("zx-hidden", custom || navigationStack.length <= 1);
    nativeTitle.textContent = pageTitle(route);
    pageHost.classList.toggle("zx-locked", config.disableScroll === true);
  }

  function ensureGlobalStyle() {
    if (document.getElementById("zx-global-style")) return;
    var style = document.createElement("style");
    style.id = "zx-global-style";
    style.textContent = convertWxss(bundle.wxss["app.wxss"] || "");
    document.head.appendChild(style);
  }

  function ensurePageStyle(route) {
    var style = document.getElementById("zx-page-style");
    if (!style) {
      style = document.createElement("style");
      style.id = "zx-page-style";
      document.head.appendChild(style);
    }
    style.textContent = convertWxss(bundle.wxss[route + ".wxss"] || "");
    currentStylePath = route;
  }

  var componentStylePaths = {};
  function ensureComponentStyle(componentPath, source) {
    var id = "zx-component-style-" + String(componentPath).replace(/[^a-zA-Z0-9_-]/g, "-");
    if (componentStylePaths[id]) return;
    componentStylePaths[id] = true;
    var style = document.createElement("style");
    style.id = id;
    style.textContent = convertWxss(source);
    document.head.appendChild(style);
  }

  function convertWxss(source) {
    return String(source || "")
      .replace(/(-?\d*\.?\d+)rpx/g, function (_, number) {
        return "calc(" + Number(number) + " * var(--zx-rpx))";
      })
      .replace(/(^|[\s,}])page(?=[\s,{.:#>])/g, "$1.zx-page")
      .replace(/:host/g, ":scope");
  }

  function instantiatePage(route, query) {
    ensureGlobalStyle();
    ensurePageStyle(route);
    var definition = loadPageDefinition(route);
    var instance = new PageInstance(route, definition, query);
    navigationStack.push(instance);
    currentPage = instance;
    currentRoute = route;
    instance._visible = true;
    updateHeader(route);
    if (typeof instance.onLoad === "function") instance.onLoad(query);
    instance.__zxRenderPage();
    if (typeof instance.onReady === "function") setTimeout(function () { instance.onReady(); }, 0);
    if (typeof instance.onShow === "function") instance.onShow();
    return instance;
  }

  function hideCurrentPage(callUnload) {
    var page = navigationStack[navigationStack.length - 1];
    if (!page) return;
    if (typeof page.onHide === "function") page.onHide();
    if (callUnload && typeof page.onUnload === "function") page.onUnload();
    page._visible = false;
    if (callUnload) page._destroyed = true;
  }

  function navigate(action, url) {
    lastNavigationError = null;
    var parsed = parseQuery(url);
    if (action === "navigateBack") {
      var delta = Number(url) || 1;
      while (delta > 0 && navigationStack.length > 1) {
        hideCurrentPage(true);
        navigationStack.pop();
        delta -= 1;
      }
      currentPage = navigationStack[navigationStack.length - 1];
      if (!currentPage) {
        navigate("reLaunch", "/pages/index/index");
        return true;
      }
      currentRoute = currentPage.route;
      ensurePageStyle(currentRoute);
      currentPage._visible = true;
      currentPage.__zxRenderPage();
      updateHeader(currentRoute);
      if (typeof currentPage.onShow === "function") currentPage.onShow();
      return true;
    }
    if (!bundle.routes.includes(parsed.route)) {
      lastNavigationError = "ROUTE_NOT_FOUND:" + parsed.route;
      wx.showToast({ title: "页面暂未配置：" + parsed.route, icon: "none" });
      return false;
    }
    if (action === "reLaunch") {
      while (navigationStack.length) {
        hideCurrentPage(true);
        navigationStack.pop();
      }
    } else if (action === "redirectTo") {
      hideCurrentPage(true);
      navigationStack.pop();
    } else {
      hideCurrentPage(false);
    }
    try {
      instantiatePage(parsed.route, parsed.query);
      pageHost.scrollTop = 0;
      return true;
    } catch (error) {
      lastNavigationError = String(error && error.stack || error && error.message || error);
      reportError(error, "navigate:" + parsed.route);
      return false;
    }
  }

  function callWithResult(options, method) {
    setTimeout(function () {
      try {
        var result = method ? method() : undefined;
        if (options && typeof options.success === "function") options.success(result);
        if (options && typeof options.complete === "function") options.complete(result);
      } catch (error) {
        if (options && typeof options.fail === "function") options.fail({ errMsg: String(error && error.message || error) });
        else reportError(error, "wx-api");
        if (options && typeof options.complete === "function") options.complete(error);
      }
    }, 0);
  }

  function showModal(options) {
    options = options || {};
    var mask = document.createElement("div");
    mask.className = "zx-mask";
    var panel = document.createElement("div");
    panel.className = "zx-modal";
    var title = document.createElement("div");
    title.className = "zx-modal-title";
    title.textContent = options.title || "提示";
    panel.appendChild(title);
    var content = document.createElement("div");
    content.className = "zx-modal-content";
    content.textContent = options.content || "";
    panel.appendChild(content);
    var input = null;
    if (options.editable) {
      input = document.createElement("input");
      input.className = "zx-modal-input";
      input.placeholder = options.placeholderText || "";
      panel.appendChild(input);
    }
    var actions = document.createElement("div");
    actions.className = "zx-modal-actions";
    if (options.showCancel !== false) {
      var cancel = document.createElement("button");
      cancel.type = "button";
      cancel.textContent = options.cancelText || "取消";
      cancel.onclick = function () {
        mask.remove();
        modalStack.pop();
        if (typeof options.success === "function") options.success({ confirm: false, cancel: true, content: input ? input.value : "" });
        if (typeof options.complete === "function") options.complete({ confirm: false, cancel: true });
      };
      actions.appendChild(cancel);
    }
    var confirm = document.createElement("button");
    confirm.type = "button";
    confirm.className = "primary";
    confirm.textContent = options.confirmText || "确定";
    confirm.onclick = function () {
      mask.remove();
      modalStack.pop();
      if (typeof options.success === "function") options.success({ confirm: true, cancel: false, content: input ? input.value : "" });
      if (typeof options.complete === "function") options.complete({ confirm: true, cancel: false });
    };
    actions.appendChild(confirm);
    panel.appendChild(actions);
    mask.appendChild(panel);
    document.body.appendChild(mask);
    modalStack.push(mask);
    if (input) setTimeout(function () { input.focus(); }, 40);
  }

  function showActionSheet(options) {
    options = options || {};
    var items = options.itemList || [];
    var mask = document.createElement("div");
    mask.className = "zx-mask";
    mask.style.alignItems = "flex-end";
    var sheet = document.createElement("div");
    sheet.className = "zx-sheet";
    items.forEach(function (item, index) {
      var button = document.createElement("button");
      button.type = "button";
      button.textContent = item;
      button.onclick = function () {
        mask.remove();
        if (typeof options.success === "function") options.success({ tapIndex: index });
      };
      sheet.appendChild(button);
    });
    var cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "cancel";
    cancel.textContent = "取消";
    cancel.onclick = function () {
      mask.remove();
      if (typeof options.fail === "function") options.fail({ errMsg: "showActionSheet:fail cancel" });
    };
    sheet.appendChild(cancel);
    mask.appendChild(sheet);
    document.body.appendChild(mask);
  }

  function showToast(options) {
    options = options || {};
    if (toastTimer) clearTimeout(toastTimer);
    var existing = document.querySelector(".zx-toast");
    if (existing) existing.remove();
    var toast = document.createElement("div");
    toast.className = "zx-toast";
    toast.textContent = options.title || "";
    document.body.appendChild(toast);
    toastTimer = setTimeout(function () { toast.remove(); }, Number(options.duration) || 1500);
  }

  function showLoading(options) {
    hideLoading();
    loadingNode = document.createElement("div");
    loadingNode.className = "zx-loading";
    loadingNode.textContent = options && options.title || "加载中";
    document.body.appendChild(loadingNode);
  }

  function hideLoading() {
    if (loadingNode) loadingNode.remove();
    loadingNode = null;
  }

  function chooseFiles(options, accept, multiple) {
    var input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.multiple = Boolean(multiple);
    input.style.display = "none";
    document.body.appendChild(input);
    input.onchange = function () {
      var files = Array.from(input.files || []);
      input.remove();
      if (!files.length) {
        if (options && typeof options.fail === "function") options.fail({ errMsg: "chooseMedia:fail cancel" });
        return;
      }
      var results = files.map(function (file) {
        return { path: URL.createObjectURL(file), size: file.size, name: file.name, type: file.type };
      });
      var detail = { tempFiles: results, tempFilePaths: results.map(function (file) { return file.path; }) };
      if (options && typeof options.success === "function") options.success(detail);
      if (options && typeof options.complete === "function") options.complete(detail);
    };
    input.click();
  }

  function readBrowserPosition(options) {
    if (!navigator.geolocation) {
      callWithResult(options, function () { throw new Error("当前设备不支持定位"); });
      return;
    }
    navigator.geolocation.getCurrentPosition(function (position) {
      var result = {
        latitude: position.coords.latitude,
        longitude: position.coords.longitude,
        speed: position.coords.speed || 0,
        accuracy: position.coords.accuracy || 0,
        errMsg: "getFuzzyLocation:ok"
      };
      if (options && typeof options.success === "function") options.success(result);
      if (options && typeof options.complete === "function") options.complete(result);
    }, function (error) {
      var failure = { errMsg: "getFuzzyLocation:fail " + (error && error.message || "permission denied") };
      if (options && typeof options.fail === "function") options.fail(failure);
      if (options && typeof options.complete === "function") options.complete(failure);
    }, { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 });
  }

  var appCloudbasePromise = null;

  function getAppCloudbase() {
    if (appCloudbasePromise) return appCloudbasePromise;
    appCloudbasePromise = new Promise(function (resolve, reject) {
      if (!window.cloudbase || typeof window.cloudbase.init !== "function") {
        reject(new Error("CLOUDBASE_SDK_UNAVAILABLE"));
        return;
      }
      try {
        var app = window.cloudbase.init({
          env: "zhonxvshenghuo-d2gx2x3u83b552dc7",
          region: "ap-shanghai",
          endPointMode: "GATEWAY",
          timeout: 20000
        });
        resolve({
          app: app,
          auth: app.auth({ persistence: "local" })
        });
      } catch (error) {
        reject(error);
      }
    });
    appCloudbasePromise.catch(function () {
      appCloudbasePromise = null;
    });
    return appCloudbasePromise;
  }

  function cloudCall(options) {
    var name = String(options && options.name || "");
    var data = options && options.data || {};
    return getAppCloudbase()
      .then(function (client) {
        return ensureAnonymousAppSession(client).then(function () {
          return client.app.callFunction({ name: name, data: data });
        });
      })
      .then(function (response) {
        var result = {
          result: response && response.result !== undefined
            ? response.result
            : response,
          errMsg: "cloud.callFunction:ok"
        };
        if (options && typeof options.success === "function") options.success(result);
        if (options && typeof options.complete === "function") options.complete(result);
      })
      .catch(function (error) {
        var code = String(error && (error.code || error.message) || "CLOUD_CALL_FAILED");
        var failure = {
          errMsg: "cloud.callFunction:fail " + code,
          error: error
        };
        if (options && typeof options.fail === "function") options.fail(failure);
        if (options && typeof options.complete === "function") options.complete(failure);
      });
  }

  function normalizeAppPhone(value) {
    var digits = String(value || "").replace(/\D/g, "");
    if (!/^1[3-9]\d{9}$/.test(digits)) {
      throw new Error("INVALID_PHONE_NUMBER");
    }
    return digits;
  }

  function normalizeAppAccount(value) {
    return String(value || "").trim().toLowerCase();
  }

  function validateAppAccount(value) {
    return /^[a-z0-9][a-z0-9._-]{3,31}$/.test(normalizeAppAccount(value));
  }

  function validateAppPassword(value) {
    var password = String(value || "");
    if (password.length < 8 || password.length > 32) return false;
    if (!/^[A-Za-z0-9]/.test(password)) return false;
    return [
      /[a-z]/,
      /[A-Z]/,
      /[0-9]/,
      /[()!@#$%^&*|?><_-]/
    ].filter(function (pattern) { return pattern.test(password); }).length >= 3;
  }

  function appAuthError(code, message) {
    var error = new Error(String(message || code || "APP_ACCOUNT_AUTH_FAILED"));
    error.code = String(code || "APP_ACCOUNT_AUTH_FAILED");
    return error;
  }

  function authUserIdentifier(user) {
    return String(
      user && (user.uid || user.id || user.userId || user.UID || user.ID) || ""
    );
  }

  function clearAppAuthSession(client) {
    return Promise.resolve()
      .then(function () { return client.auth.signOut(); })
      .catch(function () {})
      .then(function () {
        return new Promise(function (resolve) { setTimeout(resolve, 120); });
      });
  }

  function signInAppAccount(client, username, password) {
    return clearAppAuthSession(client)
      .then(function () {
        return client.auth.signIn({ username: username, password: password });
      })
      .then(function (result) {
        if (result && result.error) {
          throw appAuthError(
            result.error.code || result.error.error_code || "ACCOUNT_LOGIN_FAILED",
            result.error.error_description || result.error.message || ""
          );
        }
        return client.auth.getCurrentUser();
      })
      .then(function (user) {
        var userId = authUserIdentifier(user);
        if (!userId) throw appAuthError("AUTH_SESSION_MISSING", "账号登录后未取得云端身份");
        return { userId: userId, username: username };
      });
  }

  function ensureAnonymousAppSession(client) {
    var wait = function (ms) {
      return new Promise(function (resolve) { setTimeout(resolve, ms); });
    };
    var waitForUser = function (remaining) {
      return client.auth.getCurrentUser()
        .catch(function () { return null; })
        .then(function (user) {
          if (authUserIdentifier(user)) return user;
          if (remaining <= 0) return null;
          return wait(350).then(function () {
            return waitForUser(remaining - 1);
          });
        });
    };
    return waitForUser(2).then(function (existing) {
      if (existing) return existing;
      var attempt = function (remaining) {
        return Promise.resolve(client.auth.signInAnonymously({}))
          .then(function (result) {
            if (result && result.error) {
              if (remaining > 0) return wait(500).then(function () { return attempt(remaining - 1); });
              throw appAuthError(
                result.error.code || result.error.error_code || "ANONYMOUS_LOGIN_FAILED",
                result.error.error_description || result.error.message || ""
              );
            }
            return waitForUser(4).then(function (user) {
              if (user) return user;
              if (remaining > 0) return wait(500).then(function () { return attempt(remaining - 1); });
              throw appAuthError("ANONYMOUS_SESSION_MISSING", "匿名会话未就绪");
            });
          })
          .catch(function (error) {
            if (remaining > 0) return wait(500).then(function () { return attempt(remaining - 1); });
            throw error;
          });
      };
      return attempt(2);
    });
  }

  function signInAppAccountWhenReady(client, username, password, remaining) {
    return signInAppAccount(client, username, password).catch(function (error) {
      var code = String(error && (error.code || error.message) || "").toUpperCase();
      if (
        remaining > 0 &&
        /INVALID_USERNAME_OR_PASSWORD|INVALID_CREDENTIALS/.test(code)
      ) {
        return new Promise(function (resolve) {
          setTimeout(resolve, 1200);
        }).then(function () {
          return signInAppAccountWhenReady(client, username, password, remaining - 1);
        });
      }
      throw error;
    });
  }

  function createWechatOneClickLink(payload) {
    var accountUsername = normalizeAppAccount(payload && payload.accountUsername);
    var envVersion = ["release", "trial", "develop"].includes(
      String(payload && payload.envVersion || "release")
    )
      ? String(payload.envVersion || "release")
      : "release";
    return getAppCloudbase().then(function (client) {
      var createTicket = function (remaining) {
        return client.app.callFunction({
          name: "login",
          data: {
            action: "createWechatOneClickLogin",
            accountUsername: validateAppAccount(accountUsername) ? accountUsername : "",
            envVersion: envVersion
          }
        }).then(function (response) {
          var result = response && response.result !== undefined ? response.result : response;
          if (result && result.success === true && result.urlLink) {
            return {
              ticket: String(result.ticket || ""),
              pollKey: String(result.pollKey || ""),
              urlLink: String(result.urlLink || ""),
              expiresAt: Number(result.expiresAt) || 0
            };
          }
          var code = String(result && result.code || "WECHAT_ONE_CLICK_FAILED");
          if (code === "WECHAT_LOGIN_SESSION_REQUIRED" && remaining > 0) {
            return new Promise(function (resolve) { setTimeout(resolve, 500); })
              .then(function () { return ensureAnonymousAppSession(client); })
              .then(function () { return createTicket(remaining - 1); });
          }
          throw appAuthError(
            code,
            result && result.message || "微信一键登录启动失败"
          );
        });
      };
      return ensureAnonymousAppSession(client).then(function () {
        return createTicket(2);
      });
    }).catch(function (error) {
      var rawCode = String(error && (error.code || error.message) || "");
      var rawMessage = String(error && error.message || "");
      if (/Failed to fetch|NetworkError|ANONYMOUS_LOGIN_FAILED|PUBLIC_LOGIN_CALL_FAILED|LOGIN_PUBLIC_CALL_FAILED/i.test(rawCode + " " + rawMessage)) {
        throw appAuthError(
          "WECHAT_LOGIN_NETWORK_UNAVAILABLE",
          "暂时无法连接登录服务。请检查网络后重试，或先使用账号密码、短信验证码登录。"
        );
      }
      if (/quota|配额|LimitExceeded/i.test(rawCode + " " + rawMessage)) {
        throw appAuthError(
          "WECHAT_LOGIN_QUOTA_EXCEEDED",
          "微信授权服务当前已满额，请稍后重试或先使用账号密码登录。"
        );
      }
      throw error;
    });
  }

  function readWechatOneClickPrepared() {
    try {
      var cached = window.__zxWechatOneClickPrepared || null;
      if (cached) return cached;
      var raw = localStorage.getItem("zx_mp_zhongxu_wechat_oneclick_prepared");
      return raw ? JSON.parse(raw) : null;
    } catch (error) {
      return null;
    }
  }

  function normalizeWechatOneClickContext(payload) {
    var purpose = String(payload && payload.purpose || "login") === "bind" ? "bind" : "login";
    var explicit = normalizeAppAccount(payload && payload.accountUsername);
    var remembered = "";
    try {
      var stored = localStorage.getItem("zx_mp_zhongxu_last_login_account");
      remembered = normalizeAppAccount(stored ? JSON.parse(stored) : "");
    } catch (error) {}
    var accountUsername = validateAppAccount(explicit)
      ? explicit
      : validateAppAccount(remembered)
        ? remembered
        : "";
    return { purpose: purpose, accountUsername: accountUsername };
  }

  function wechatOneClickPreparedMatches(prepared, payload) {
    var context = normalizeWechatOneClickContext(payload);
    return Boolean(
      prepared &&
      prepared.urlLink &&
      /^[a-f0-9]{24}$/.test(String(prepared.ticket || "")) &&
      /^[a-f0-9]{32}$/.test(String(prepared.pollKey || "")) &&
      Number(prepared.expiresAt || 0) > Date.now() + 5000 &&
      prepared.purpose === context.purpose &&
      String(prepared.accountUsername || "") === context.accountUsername
    );
  }

  function wechatStandaloneTarget(urlLink) {
    var standalone = Boolean(
      window.navigator &&
      window.navigator.standalone === true
    ) || Boolean(
      window.matchMedia &&
      window.matchMedia("(display-mode: standalone)").matches
    );
    if (!standalone) return String(urlLink || "");
    var matched = String(urlLink || "").match(
      /^https:\/\/(?:wxmpurl|wxaurl)\.cn\/([A-Za-z0-9_-]+)/i
    );
    return matched && matched[1]
      ? "weixin://dl/business/?t=" + matched[1]
      : String(urlLink || "");
  }

  var recorderCallbacks = {};
  var activeRecorder = null;
  var recorderManager = {
    onStart: function (callback) { recorderCallbacks.start = callback; },
    onStop: function (callback) { recorderCallbacks.stop = callback; },
    onError: function (callback) { recorderCallbacks.error = callback; },
    start: function (options) {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder) {
        if (recorderCallbacks.error) recorderCallbacks.error({ errMsg: "录音能力不可用" });
        return;
      }
      navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
        window.__zxRecordedStream = stream;
        var chunks = [];
        activeRecorder = new MediaRecorder(stream);
        activeRecorder.ondataavailable = function (event) {
          if (event.data && event.data.size) chunks.push(event.data);
        };
        activeRecorder.__zxChunks = chunks;
        activeRecorder.start();
        if (recorderCallbacks.start) recorderCallbacks.start(options || {});
      }).catch(function (error) {
        if (recorderCallbacks.error) recorderCallbacks.error({ errMsg: "麦克风权限失败：" + error.message });
      });
    },
    stop: function () {
      var stream = window.__zxRecordedStream;
      var finish = function (tempFilePath) {
        if (stream) stream.getTracks().forEach(function (track) { track.stop(); });
        window.__zxRecordedStream = null;
        if (recorderCallbacks.stop) {
          recorderCallbacks.stop({ tempFilePath: tempFilePath || "", duration: 0 });
        }
        activeRecorder = null;
      };
      if (activeRecorder && activeRecorder.state !== "inactive") {
        activeRecorder.onstop = function () {
          var blob = new Blob(activeRecorder.__zxChunks || [], {
            type: activeRecorder.mimeType || "audio/webm"
          });
          finish(URL.createObjectURL(blob));
        };
        activeRecorder.stop();
      } else {
        finish("");
      }
    }
  };

  var wx = {
    getStorageSync: function (key) {
      try {
        var value = localStorage.getItem("zx_mp_" + key);
        return value === null ? "" : JSON.parse(value);
      } catch (error) {
        return "";
      }
    },
    setStorageSync: function (key, value) {
      localStorage.setItem("zx_mp_" + key, JSON.stringify(value));
    },
    removeStorageSync: function (key) {
      localStorage.removeItem("zx_mp_" + key);
    },
    clearStorageSync: function () {
      Object.keys(localStorage).filter(function (key) { return key.indexOf("zx_mp_") === 0; }).forEach(function (key) {
        localStorage.removeItem(key);
      });
    },
    getSystemInfoSync: function () {
      return {
        windowWidth: window.innerWidth,
        windowHeight: window.innerHeight,
        screenWidth: screen.width,
        screenHeight: screen.height,
        pixelRatio: window.devicePixelRatio || 1,
        statusBarHeight: 0,
        platform: "android",
        system: "Android"
      };
    },
    getWindowInfo: function () {
      return {
        windowWidth: window.innerWidth,
        windowHeight: window.innerHeight,
        screenWidth: screen.width,
        screenHeight: screen.height,
        pixelRatio: window.devicePixelRatio || 1,
        statusBarHeight: 0
      };
    },
    getMenuButtonBoundingClientRect: function () {
      return { top: 6, right: window.innerWidth - 10, bottom: 38, left: window.innerWidth - 94, width: 84, height: 32 };
    },
    getAccountInfoSync: function () {
      return { miniProgram: { envVersion: "release", appId: "zhongxu-app" } };
    },
    showToast: showToast,
    hideToast: function () {
      var toast = document.querySelector(".zx-toast");
      if (toast) toast.remove();
    },
    showModal: showModal,
    showActionSheet: showActionSheet,
    showLoading: showLoading,
    hideLoading: hideLoading,
    navigateTo: function (options) { callWithResult(options, function () { if (!navigate("navigateTo", options.url)) throw new Error("页面不存在"); }); },
    redirectTo: function (options) { callWithResult(options, function () { if (!navigate("redirectTo", options.url)) throw new Error("页面不存在"); }); },
    reLaunch: function (options) { callWithResult(options, function () { if (!navigate("reLaunch", options.url)) throw new Error("页面不存在"); }); },
    switchTab: function (options) { callWithResult(options, function () { if (!navigate("reLaunch", options.url)) throw new Error("页面不存在"); }); },
    navigateBack: function (options) { callWithResult(options, function () { navigate("navigateBack", String(options && options.delta || 1)); }); },
    navigateToMiniProgram: function (options) {
      showModal({ title: "即将打开外部小程序", content: "当前 APP 版本会优先保留站内流程；外部小程序跳转需配置对应 AppID 后启用。", showCancel: false });
      if (options && typeof options.fail === "function") options.fail({ errMsg: "navigateToMiniProgram:fail not configured" });
    },
    setNavigationBarTitle: function (options) {
      nativeTitle.textContent = options && options.title || pageTitle(currentRoute);
    },
    pageScrollTo: function (options) {
      if (!pageHost) return;
      var selector = options && options.selector;
      if (selector) {
        var target = pageHost.querySelector(selector);
        if (!target) {
          if (options && typeof options.fail === "function") {
            options.fail({ errMsg: "pageScrollTo:fail selector not found" });
          }
          return;
        }
        var hostRect = pageHost.getBoundingClientRect();
        var targetRect = target.getBoundingClientRect();
        var nextTop = Math.max(
          0,
          pageHost.scrollTop + targetRect.top - hostRect.top - 16
        );
        if (typeof pageHost.scrollTo === "function") {
          pageHost.scrollTo({
            top: nextTop,
            behavior: Number(options.duration) > 0 ? "smooth" : "auto"
          });
        } else {
          pageHost.scrollTop = nextTop;
        }
        if (options && typeof options.success === "function") options.success({});
        return;
      }
      pageHost.scrollTop = Number(options && options.scrollTop || 0);
      if (options && typeof options.success === "function") options.success({});
    },
    stopPullDownRefresh: function () {},
    nextTick: function (callback) { setTimeout(callback, 0); },
    request: function (options) {
      fetch(options.url, {
        method: options.method || "GET",
        headers: options.header || {},
        body: options.data === undefined ? undefined : (typeof options.data === "string" ? options.data : JSON.stringify(options.data))
      }).then(function (response) {
        return response.text().then(function (text) {
          var data = text;
          try { data = JSON.parse(text); } catch (error) {}
          if (options.success) options.success({ statusCode: response.status, data: data, header: {} });
          if (options.complete) options.complete();
        });
      }).catch(function (error) {
        if (options.fail) options.fail({ errMsg: error.message });
        if (options.complete) options.complete();
      });
    },
    downloadFile: function (options) {
      var anchor = document.createElement("a");
      anchor.href = resolveAsset(options.url);
      anchor.download = options.filePath || "";
      anchor.click();
      if (options.success) options.success({ tempFilePath: anchor.href, statusCode: 200 });
      if (options.complete) options.complete();
    },
    saveFile: function (options) {
      if (options.success) options.success({ savedFilePath: options.tempFilePath || "" });
      if (options.complete) options.complete();
    },
    getFileSystemManager: function () {
      return {
        writeFile: function (options) {
          try {
            pathValues[options.filePath] = options.data;
            if (options.success) options.success({});
          } catch (error) { if (options.fail) options.fail({ errMsg: error.message }); }
          if (options.complete) options.complete();
        },
        readFile: function (options) {
          var value = pathValues[options.filePath];
          if (value === undefined) {
            if (options.fail) options.fail({ errMsg: "file not found" });
          } else if (options.success) {
            options.success({ data: value });
          }
          if (options.complete) options.complete();
        }
      };
    },
    chooseImage: function (options) { chooseFiles(options, "image/*", (options && options.count || 1) > 1); },
    chooseMedia: function (options) {
      var types = options && options.mediaType || ["image", "video"];
      chooseFiles(options, types.includes("video") ? "image/*,video/*" : "image/*", (options && options.count || 1) > 1);
    },
    chooseVideo: function (options) { chooseFiles(options, "video/*", false); },
    chooseMessageFile: function (options) { chooseFiles(options, "", (options && options.count || 1) > 1); },
    compressImage: function (options) {
      if (options.success) options.success({ tempFilePath: options.src });
      if (options.complete) options.complete();
    },
    getImageInfo: function (options) {
      var image = new Image();
      image.onload = function () {
        if (options.success) options.success({ width: image.naturalWidth, height: image.naturalHeight, path: options.src });
        if (options.complete) options.complete();
      };
      image.onerror = function () {
        if (options.fail) options.fail({ errMsg: "读取图片失败" });
        if (options.complete) options.complete();
      };
      image.src = resolveAsset(options.src);
    },
    previewImage: function (options) {
      var urls = options.urls || [];
      var current = options.current || urls[0];
      if (!current) return;
      var mask = document.createElement("div");
      mask.className = "zx-mask";
      var image = document.createElement("img");
      image.src = resolveAsset(current);
      image.style.maxWidth = "96vw";
      image.style.maxHeight = "88vh";
      mask.appendChild(image);
      mask.onclick = function () { mask.remove(); };
      document.body.appendChild(mask);
    },
    previewMedia: function (options) {
      var sources = options.sources || [];
      var source = sources[0];
      if (!source) return;
      var mask = document.createElement("div");
      mask.className = "zx-mask";
      var media = document.createElement(source.type === "video" ? "video" : "img");
      media.src = resolveAsset(source.url);
      media.controls = true;
      media.style.maxWidth = "96vw";
      media.style.maxHeight = "88vh";
      mask.appendChild(media);
      mask.onclick = function (event) { if (event.target === mask) mask.remove(); };
      document.body.appendChild(mask);
    },
    openDocument: function () {
      showToast({ title: "请使用浏览器打开该文件", icon: "none" });
    },
    saveImageToPhotosAlbum: function (options) {
      var source = String(options && (options.filePath || options.tempFilePath || options.url) || "");
      if (!source) {
        if (options && options.fail) options.fail({ errMsg: "saveImageToPhotosAlbum:missing filePath" });
        if (options && options.complete) options.complete();
        return;
      }
      if (window.ZhongXuNative && typeof window.ZhongXuNative.saveImageData === "function" && /^data:image\//.test(source)) {
        try {
          var nativeResult = String(window.ZhongXuNative.saveImageData(
            source,
            "众需生活书稿-" + Date.now() + ".jpg"
          ) || "");
          if (nativeResult === "ok") {
            if (options && options.success) options.success({});
            if (options && options.complete) options.complete();
            return;
          }
          if (options && options.fail) options.fail({ errMsg: nativeResult || "保存到相册失败" });
          if (options && options.complete) options.complete();
          return;
        } catch (nativeError) {
          if (options && options.fail) options.fail({ errMsg: nativeError && nativeError.message || "保存到相册失败" });
          if (options && options.complete) options.complete();
          return;
        }
      }
      var anchor = document.createElement("a");
      anchor.href = source;
      anchor.download = "众需生活书稿.jpg";
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      if (options && options.success) options.success({});
      if (options && options.complete) options.complete();
    },
    saveVideoToPhotosAlbum: function (options) {
      wx.downloadFile(options);
    },
    setClipboardData: function (options) {
      var text = String(options && options.data || "");
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () {
          if (options.success) options.success({});
          if (options.complete) options.complete();
        }).catch(function () { fallbackCopy(text, options); });
      } else {
        fallbackCopy(text, options);
      }
    },
    getClipboardData: function (options) {
      if (navigator.clipboard && navigator.clipboard.readText) {
        navigator.clipboard.readText().then(function (data) {
          if (options.success) options.success({ data: data });
          if (options.complete) options.complete();
        }).catch(function () {
          if (options.fail) options.fail({ errMsg: "读取剪贴板失败" });
        });
      } else if (options.fail) {
        options.fail({ errMsg: "读取剪贴板失败" });
      }
    },
    __zxAppShell: true,
    __zxAppShellVersion: bundle.version,
    checkAppUpdate: function (options) {
      if (options && options.manual !== false) {
        showToast({ title: "正在检查APP更新", icon: "none", duration: 1200 });
      }
      setTimeout(function () {
        window.location.href = "zxapp://check-update";
      }, 80);
      if (options && options.success) options.success({ version: bundle.version });
      if (options && options.complete) options.complete();
      return { version: bundle.version };
    },
    login: function (options) {
      callWithResult(options, function () {
        throw new Error("APP_WECHAT_LOGIN_UNAVAILABLE");
      });
    },
    appAuthSendSmsCode: function (phoneNumber) {
      var phone = normalizeAppPhone(phoneNumber);
      return getAppCloudbase().then(function (client) {
        return client.auth.getVerification({
          target: "ANY",
          phone_number: "+86 " + phone
        });
      });
    },
    appAuthSignInWithSms: function (payload) {
      var phone = normalizeAppPhone(payload && payload.phoneNumber);
      var verificationCode = String(payload && payload.verificationCode || "").trim();
      if (!/^\d{6}$/.test(verificationCode)) {
        return Promise.reject(new Error("INVALID_SMS_CODE"));
      }
      return getAppCloudbase().then(function (client) {
        return clearAppAuthSession(client).then(function () {
          return client.auth.signInWithSms({
            verificationInfo: payload.verificationInfo || {},
            verificationCode: verificationCode,
            phoneNum: "+86 " + phone
          });
        }).then(function () {
          return client.auth.getCurrentUser();
        }).then(function (user) {
          return {
            userId: String(
              user && (user.uid || user.id || user.userId) || ""
            ),
            phoneMasked: phone.slice(0, 3) + "****" + phone.slice(-4)
          };
        });
      });
    },
    appAuthSignInWithAccount: function (payload) {
      var username = normalizeAppAccount(payload && payload.username);
      var password = String(payload && payload.password || "");
      if (!validateAppAccount(username)) {
        return Promise.reject(appAuthError(
          "INVALID_ACCOUNT_NAME",
          "账号需为4-32位字母、数字或点号短横线，且以字母或数字开头"
        ));
      }
      if (!validateAppPassword(password)) {
        return Promise.reject(appAuthError(
          "INVALID_ACCOUNT_PASSWORD",
          "密码需为8-32位，并至少包含大小写字母、数字、符号中的三类"
        ));
      }
      return getAppCloudbase().then(function (client) {
        return signInAppAccount(client, username, password);
      });
    },
    appAuthRegisterWithAccount: function (payload) {
      var username = normalizeAppAccount(payload && payload.username);
      var password = String(payload && payload.password || "");
      if (!validateAppAccount(username)) {
        return Promise.reject(appAuthError(
          "INVALID_ACCOUNT_NAME",
          "账号需为4-32位字母、数字或点号短横线，且以字母或数字开头"
        ));
      }
      if (!validateAppPassword(password)) {
        return Promise.reject(appAuthError(
          "INVALID_ACCOUNT_PASSWORD",
          "密码需为8-32位，并至少包含大小写字母、数字、符号中的三类"
        ));
      }
      return getAppCloudbase().then(function (client) {
        return ensureAnonymousAppSession(client)
          .then(function () {
            return new Promise(function (resolve) { setTimeout(resolve, 450); });
          })
          .then(function () {
            return client.app.callFunction({
              name: "login",
              data: {
                action: "registerAccount",
                username: username,
                password: password
              }
            });
          })
          .then(function (response) {
            var result = response && response.result !== undefined ? response.result : response;
            if (!result || result.success !== true) {
              throw appAuthError(
                result && result.code || "ACCOUNT_REGISTER_FAILED",
                result && result.message || ""
              );
            }
            return signInAppAccount(client, username, password);
          })
          .catch(function (error) {
            return client.auth.signOut().catch(function () {}).then(function () {
              throw error;
            });
          });
      });
    },
    appAuthPublicLoginCall: function (action, payload) {
      return getAppCloudbase().then(function (client) {
        return ensureAnonymousAppSession(client).then(function () {
          return client.app.callFunction({
            name: "login",
            data: {
              action: String(action || ""),
              ...(payload && typeof payload === "object" ? payload : {})
            }
          });
        });
      }).then(function (response) {
        var result = response && response.result !== undefined
          ? response.result
          : response;
        if (result && result.success !== false) return result;
        throw appAuthError(
          result && result.code || "PUBLIC_LOGIN_CALL_FAILED",
          result && result.message || "登录服务调用失败"
        );
      });
    },
    appAuthWechatQrStart: function () {
      return getAppCloudbase().then(function (client) {
        var wait = function (ms) {
          return new Promise(function (resolve) { setTimeout(resolve, ms); });
        };
        var createTicket = function (remaining) {
          return wait(450).then(function () {
            return client.app.callFunction({
              name: "login",
              data: { action: "createWechatLoginTicket" }
            });
          }).then(function (response) {
            var result = response && response.result !== undefined ? response.result : response;
            if (result && result.success === true) {
              return {
                ticket: String(result.ticket || ""),
                pollKey: String(result.pollKey || ""),
                qrUrl: String(result.qrUrl || ""),
                expiresAt: Number(result.expiresAt) || 0
              };
            }
            var code = String(result && result.code || "WECHAT_QR_CREATE_FAILED");
            if (code === "WECHAT_LOGIN_SESSION_REQUIRED" && remaining > 0) {
              return wait(700).then(function () {
                return ensureAnonymousAppSession(client);
              }).then(function () {
                return createTicket(remaining - 1);
              });
            }
            throw appAuthError(
              code,
              result && result.message || "微信二维码生成失败"
            );
          });
        };
        return ensureAnonymousAppSession(client).then(function () {
          return createTicket(3);
        });
      });
    },
    appAuthWechatOneClickStart: function (payload) {
      return createWechatOneClickLink(payload);
    },
    appAuthWechatOneClickPrepare: function (payload) {
      var context = normalizeWechatOneClickContext(payload);
      var existing = readWechatOneClickPrepared();
      if (wechatOneClickPreparedMatches(existing, context)) {
        window.__zxWechatOneClickPrepared = existing;
        return Promise.resolve(existing);
      }
      if (window.__zxWechatOneClickPreparePromise) {
        return window.__zxWechatOneClickPreparePromise;
      }
      window.__zxWechatOneClickPreparePromise = createWechatOneClickLink({
        accountUsername: context.accountUsername,
        envVersion: "release"
      }).then(function (result) {
        var prepared = {
          ticket: result.ticket,
          pollKey: result.pollKey,
          urlLink: result.urlLink,
          expiresAt: result.expiresAt,
          purpose: context.purpose,
          accountUsername: context.accountUsername
        };
        window.__zxWechatOneClickPrepared = prepared;
        localStorage.setItem(
          "zx_mp_zhongxu_wechat_oneclick_prepared",
          JSON.stringify(prepared)
        );
        return prepared;
      }).finally(function () {
        window.__zxWechatOneClickPreparePromise = null;
      });
      return window.__zxWechatOneClickPreparePromise;
    },
    appAuthWechatOneClickOpenPrepared: function (payload) {
      var context = normalizeWechatOneClickContext(payload);
      var prepared = readWechatOneClickPrepared();
      if (!wechatOneClickPreparedMatches(prepared, payload)) return null;
      window.__zxWechatOneClickPrepared = null;
      localStorage.removeItem("zx_mp_zhongxu_wechat_oneclick_prepared");
      localStorage.setItem(
        "zx_mp_zhongxu_wechat_oneclick_pending",
        JSON.stringify({
          ticket: prepared.ticket,
          pollKey: prepared.pollKey,
          expiresAt: Number(prepared.expiresAt) || 0,
          purpose: context.purpose,
          bindAccount: context.purpose === "bind"
            ? String(prepared.accountUsername || "")
            : ""
        })
      );
      try {
        var target = wechatStandaloneTarget(prepared.urlLink);
        window.__zxLastExternalTarget = target;
        window.location.href = target;
      } catch (error) {}
      return prepared;
    },
    openWechatUrlLink: function (options) {
      var url = String(options && options.url || "").trim();
      if (!/^https:\/\//i.test(url)) {
        if (options && typeof options.fail === "function") {
          options.fail({ errMsg: "微信登录入口无效" });
        }
        return;
      }
      try {
        window.location.href = url;
        if (options && typeof options.success === "function") options.success({});
      } catch (error) {
        if (options && typeof options.fail === "function") {
          options.fail({ errMsg: error && error.message || "无法打开微信授权" });
        }
      }
    },
    appAuthWechatQrPoll: function (payload) {
      var ticket = String(payload && payload.ticket || "").trim().toLowerCase();
      var pollKey = String(payload && payload.pollKey || "").trim().toLowerCase();
      if (!/^[a-f0-9]{24}$/.test(ticket) || !/^[a-f0-9]{32}$/.test(pollKey)) {
        return Promise.reject(appAuthError("WECHAT_TICKET_INVALID", "登录二维码无效"));
      }
      return getAppCloudbase().then(function (client) {
        return client.app.callFunction({
          name: "login",
          data: { action: "pollWechatLogin", ticket: ticket, pollKey: pollKey }
        }).then(function (response) {
          var result = response && response.result !== undefined ? response.result : response;
          if (!result || result.success !== true) {
            throw appAuthError(
              result && result.code || "WECHAT_QR_POLL_FAILED",
              result && result.message || "微信登录状态查询失败"
            );
          }
          if (result.status !== "confirmed") {
            return { status: String(result.status || "pending") };
          }
          return client.auth.signOut().catch(function () {}).then(function () {
            return signInAppAccountWhenReady(
              client,
              normalizeAppAccount(result.username),
              String(result.password || ""),
              5
            );
          }).then(function (session) {
            return {
              status: "confirmed",
              session: session
            };
          });
        });
      });
    },
    appAuthSignOut: function () {
      return getAppCloudbase()
        .then(function (client) { return client.auth.signOut(); })
        .catch(function () {});
    },
    getSetting: function (options) {
      callWithResult(options, function () { return { authSetting: {} }; });
    },
    authorize: function (options) { callWithResult(options, function () { return {}; }); },
    openSetting: function (options) {
      showToast({ title: "请在手机系统设置中打开对应权限", icon: "none", duration: 2200 });
      callWithResult(options, function () { return { authSetting: {} }; });
    },
    getPrivacySetting: function (options) {
      callWithResult(options, function () { return { needAuthorization: false, privacyContractName: "众需生活隐私保护协议" }; });
    },
    requirePrivacyAuthorize: function (options) {
      showModal({
        title: "隐私保护提示",
        content: "使用相机、麦克风和定位前，请确认已阅读众需生活隐私保护协议。",
        confirmText: "同意",
        success: function (result) {
          if (result.confirm) {
            if (options && options.success) options.success({});
          } else if (options && options.fail) {
            options.fail({ errMsg: "privacy denied" });
          }
        }
      });
    },
    openPrivacyContract: function () {
      navigate("navigateTo", "/pages/privacy/privacy");
    },
    getFuzzyLocation: readBrowserPosition,
    chooseLocation: function (options) {
      readBrowserPosition({
        success: function (position) {
          var result = Object.assign({ name: "当前位置", address: "当前位置", errMsg: "chooseLocation:ok" }, position);
          if (options && options.success) options.success(result);
          if (options && options.complete) options.complete(result);
        },
        fail: options && options.fail,
        complete: options && options.complete
      });
    },
    openLocation: function (options) {
      var url = "https://uri.amap.com/marker?position=" + options.longitude + "," + options.latitude + "&name=" + encodeURIComponent(options.name || options.address || "位置");
      window.open(url, "_blank");
    },
    scanCode: function (options) {
      showModal({
        title: "扫一扫",
        content: "当前安卓运行层尚未接入原生扫码桥。可先输入二维码内容继续本次流程。",
        editable: true,
        placeholderText: "输入二维码内容",
        confirmText: "继续",
        cancelText: "取消",
        success: function (result) {
          if (result.confirm && result.content) {
            if (options.success) options.success({ result: result.content, scanType: "QR_CODE" });
          } else if (options.fail) {
            options.fail({ errMsg: "scanCode:fail cancel" });
          }
          if (options.complete) options.complete();
        }
      });
    },
    makePhoneCall: function (options) {
      if (options && options.phoneNumber) window.location.href = "tel:" + options.phoneNumber;
    },
    vibrateShort: function (options) {
      if (navigator.vibrate) navigator.vibrate(15);
      if (options && options.success) options.success();
    },
    getRecorderManager: function () { return recorderManager; },
    createInnerAudioContext: function () {
      var audio = new Audio();
      audio.autoplay = false;
      var context = {
        src: "",
        play: function () { audio.play().catch(function () {}); },
        pause: function () { audio.pause(); },
        stop: function () { audio.pause(); audio.currentTime = 0; },
        seek: function (position) { audio.currentTime = Number(position) / 1000; },
        destroy: function () { audio.pause(); audio.src = ""; },
        onPlay: function (callback) { audio.addEventListener("play", callback); },
        onPause: function (callback) { audio.addEventListener("pause", callback); },
        onStop: function (callback) { audio.addEventListener("pause", function () { if (audio.currentTime === 0) callback(); }); },
        onEnded: function (callback) { audio.addEventListener("ended", callback); },
        onSeeking: function (callback) { audio.addEventListener("seeking", callback); },
        onSeeked: function (callback) { audio.addEventListener("seeked", callback); },
        onTimeUpdate: function (callback) { audio.addEventListener("timeupdate", callback); },
        onError: function (callback) { audio.addEventListener("error", callback); },
        offPlay: function () {},
        offPause: function () {},
        offStop: function () {},
        offEnded: function () {},
        offError: function () {},
        get duration() { return audio.duration || 0; },
        get currentTime() { return audio.currentTime || 0; },
        get paused() { return audio.paused; }
      };
      Object.defineProperty(context, "src", {
        get: function () { return audio.src; },
        set: function (value) { audio.src = resolveAsset(value); }
      });
      return context;
    },
    getBackgroundAudioManager: function () {
      var audio = document.getElementById("zx-background-audio");
      if (!audio) {
        audio = new Audio();
        audio.id = "zx-background-audio";
        audio.loop = false;
        document.body.appendChild(audio);
      }
      if (audio.__zxWrapped) return audio.__zxWrapped;
      var manager = {
        title: "",
        epname: "",
        singer: "",
        coverImgUrl: "",
        play: function () { audio.play().catch(function () {}); },
        pause: function () { audio.pause(); },
        stop: function () { audio.pause(); audio.currentTime = 0; },
        seek: function (position) { audio.currentTime = Number(position) || 0; },
        onPlay: function (callback) { audio.addEventListener("play", callback); },
        onPause: function (callback) { audio.addEventListener("pause", callback); },
        onStop: function (callback) { audio.addEventListener("pause", function () { if (audio.currentTime === 0) callback(); }); },
        onEnded: function (callback) { audio.addEventListener("ended", callback); },
        onTimeUpdate: function (callback) { audio.addEventListener("timeupdate", callback); },
        onError: function (callback) { audio.addEventListener("error", callback); },
        onCanplay: function (callback) { audio.addEventListener("canplay", callback); },
        onWaiting: function (callback) { audio.addEventListener("waiting", callback); },
        onSeeking: function (callback) { audio.addEventListener("seeking", callback); },
        onSeeked: function (callback) { audio.addEventListener("seeked", callback); },
        onNext: function () {},
        onPrev: function () {},
        get duration() { return audio.duration || 0; },
        get currentTime() { return audio.currentTime || 0; },
        get paused() { return audio.paused; }
      };
      Object.defineProperty(manager, "src", {
        get: function () { return audio.src; },
        set: function (value) { audio.src = resolveAsset(value); }
      });
      audio.__zxWrapped = manager;
      return manager;
    },
    createVideoContext: function (id) {
      var element = document.getElementById(id) || document.querySelector("[id='" + id + "']");
      return {
        play: function () { if (element) element.play(); },
        pause: function () { if (element) element.pause(); },
        stop: function () { if (element) { element.pause(); element.currentTime = 0; } },
        seek: function (value) { if (element) element.currentTime = Number(value); },
        requestFullScreen: function (options) { if (element && element.requestFullscreen) element.requestFullscreen().then(function () { if (options && options.success) options.success(); }); }
      };
    },
    createSelectorQuery: function () {
      var selectors = [];
      var callback = null;
      var query = {
        select: function (selector) {
          var current = { selector: selector, fields: null };
          selectors.push(current);
          return {
            boundingClientRect: function (fields) { current.fields = fields || {}; return query; },
            fields: function (fields) { current.fields = fields || {}; return query; }
          };
        },
        selectAll: function (selector) {
          var current = { selector: selector, all: true, fields: null };
          selectors.push(current);
          return {
            boundingClientRect: function (fields) { current.fields = fields || {}; return query; },
            fields: function (fields) { current.fields = fields || {}; return query; }
          };
        },
        exec: function (handler) {
          callback = handler;
          var results = selectors.map(function (item) {
            if (item.all) return Array.from(pageHost.querySelectorAll(item.selector)).map(function (node) { return nodeRect(node, item.fields); });
            return nodeRect(pageHost.querySelector(item.selector), item.fields);
          });
          setTimeout(function () { if (callback) callback(results); }, 0);
        }
      };
      return query;
    },
    createCanvasContext: function (id) {
      var canvas = document.querySelector("[canvas-id='" + id + "']") || document.getElementById(id);
      if (!canvas || !canvas.getContext) return null;
      var styleWidth = parseFloat(canvas.style && canvas.style.width) || 0;
      var styleHeight = parseFloat(canvas.style && canvas.style.height) || 0;
      if (canvas.width < 2 || (styleWidth && canvas.width !== Math.round(styleWidth))) {
        canvas.width = Math.round(styleWidth || canvas.width || 300);
      }
      if (canvas.height < 2 || (styleHeight && canvas.height !== Math.round(styleHeight))) {
        canvas.height = Math.round(styleHeight || canvas.height || 150);
      }
      var context = canvas.getContext("2d");
      if (!context) return null;
      var fontFamily = "\"PingFang SC\",\"Microsoft YaHei\",sans-serif";
      var wrapper = {
        canvas: canvas,
        setFillStyle: function (value) { context.fillStyle = value; },
        setStrokeStyle: function (value) { context.strokeStyle = value; },
        setLineWidth: function (value) { context.lineWidth = value; },
        setLineCap: function (value) { context.lineCap = value; },
        setLineJoin: function (value) { context.lineJoin = value; },
        setGlobalAlpha: function (value) { context.globalAlpha = value; },
        setFontSize: function (value) { context.font = Math.max(1, Number(value) || 16) + "px " + fontFamily; },
        setTextAlign: function (value) { context.textAlign = value; },
        setTextBaseline: function (value) { context.textBaseline = value; },
        fillRect: function () { context.fillRect.apply(context, arguments); },
        strokeRect: function () { context.strokeRect.apply(context, arguments); },
        clearRect: function () { context.clearRect.apply(context, arguments); },
        fillText: function () { context.fillText.apply(context, arguments); },
        strokeText: function () { context.strokeText.apply(context, arguments); },
        measureText: function () { return context.measureText.apply(context, arguments); },
        beginPath: function () { context.beginPath(); },
        closePath: function () { context.closePath(); },
        moveTo: function () { context.moveTo.apply(context, arguments); },
        lineTo: function () { context.lineTo.apply(context, arguments); },
        rect: function () { context.rect.apply(context, arguments); },
        arc: function () { context.arc.apply(context, arguments); },
        fill: function () { context.fill(); },
        stroke: function () { context.stroke(); },
        save: function () { context.save(); },
        restore: function () { context.restore(); },
        translate: function () { context.translate.apply(context, arguments); },
        rotate: function () { context.rotate.apply(context, arguments); },
        scale: function () { context.scale.apply(context, arguments); },
        clip: function () { context.clip(); },
        drawImage: function () { context.drawImage.apply(context, arguments); },
        draw: function (_reserve, callback) {
          var done = typeof _reserve === "function" ? _reserve : callback;
          setTimeout(function () { if (typeof done === "function") done(); }, 0);
        }
      };
      return wrapper;
    },
    canvasToTempFilePath: function (options) {
      var settings = options || {};
      var canvas = settings.canvas ||
        document.querySelector("[canvas-id='" + settings.canvasId + "']") ||
        document.getElementById(settings.canvasId);
      if (!canvas || !canvas.toDataURL) {
        if (settings.fail) settings.fail({ errMsg: "canvasToTempFilePath:canvas not found" });
        if (settings.complete) settings.complete();
        return;
      }
      try {
        var mime = String(settings.fileType || "png").toLowerCase() === "jpg" ? "image/jpeg" : "image/png";
        var quality = Math.max(0.1, Math.min(1, Number(settings.quality) || 0.92));
        var tempFilePath = canvas.toDataURL(mime, quality);
        setTimeout(function () {
          if (settings.success) settings.success({ tempFilePath: tempFilePath });
          if (settings.complete) settings.complete({ tempFilePath: tempFilePath });
        }, 0);
      } catch (error) {
        if (settings.fail) settings.fail({ errMsg: error && error.message || "canvas export failed" });
        if (settings.complete) settings.complete();
      }
    },
    saveCanvasToPhotosAlbum: function (options) {
      if (options.success) options.success({});
    },
    showShareMenu: function () {},
    shareFileMessage: function (options) { if (options.fail) options.fail({ errMsg: "分享能力需原生桥" }); },
    showShareImageMenu: function (options) { if (options.fail) options.fail({ errMsg: "分享能力需原生桥" }); },
    getChannelsLiveInfo: function (options) { if (options.fail) options.fail({ errMsg: "当前账号暂不支持视频号直播信息" }); },
    openChannelsLive: function (options) { if (options.fail) options.fail({ errMsg: "当前账号暂不支持视频号直播" }); },
    requestPayment: function (options) { if (options.fail) options.fail({ errMsg: "支付需在微信或正式支付SDK中完成" }); },
    createLivePusherContext: function () {
      return { start: function () {}, stop: function () {}, switchCamera: function () {} };
    },
    createCameraContext: function () {
      return {
        takePhoto: function (options) {
          var active = window.__zxActiveCamera;
          if (!active || !active.video) {
            showToast({ title: "请先允许相机权限", icon: "none" });
            if (options && options.fail) options.fail({ errMsg: "camera permission required" });
            return;
          }
          var canvas = document.createElement("canvas");
          canvas.width = active.video.videoWidth || 720;
          canvas.height = active.video.videoHeight || 1280;
          canvas.getContext("2d").drawImage(active.video, 0, 0, canvas.width, canvas.height);
          canvas.toBlob(function (blob) {
            var result = { tempImagePath: blob ? URL.createObjectURL(blob) : "" };
            if (options && options.success) options.success(result);
            if (options && options.complete) options.complete(result);
          }, "image/jpeg", 0.92);
        },
        startRecord: function () {},
        stopRecord: function () {}
      };
    },
    cloud: {
      init: function () {},
      callFunction: cloudCall,
      uploadFile: function (options) { return cloudCall(options); },
      downloadFile: function (options) { return cloudCall(options); },
      deleteFile: function (options) { return cloudCall(options); },
      getTempFileURL: function (options) { return cloudCall(options); }
    }
  };

  function fallbackCopy(text, options) {
    var area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    try {
      document.execCommand("copy");
      if (options && options.success) options.success({});
    } catch (error) {
      if (options && options.fail) options.fail({ errMsg: error.message });
    }
    area.remove();
    if (options && options.complete) options.complete();
  }

  function nodeRect(node, fields) {
    if (!node) return null;
    var rect = node.getBoundingClientRect();
    var result = {
      id: node.id || "",
      dataset: Object.assign({}, node.dataset || {}),
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height
    };
    if (fields && fields.size) {
      result.width = rect.width;
      result.height = rect.height;
    }
    return result;
  }

  window.wx = wx;
  window.Page = function (definition) { pendingPageDefinition = definition; };
  window.Component = function (definition) { pendingComponentDefinition = definition; };
  window.App = function (definition) { pendingAppDefinition = definition; };
  window.getCurrentPages = function () { return navigationStack.slice(); };
  window.getApp = function () { return appInstance; };

  nativeBack.addEventListener("click", function () {
    if (navigationStack.length > 1) wx.navigateBack({ delta: 1 });
  });

  function bootstrap() {
    ensureGlobalStyle();
    requireModule("app.js", "runtime");
    if (!pendingAppDefinition) throw new Error("APP 未注册");
    appInstance = Object.assign({}, pendingAppDefinition);
    appInstance.globalData = clone(pendingAppDefinition.globalData || {});
    if (typeof appInstance.onLaunch === "function") appInstance.onLaunch({ path: "pages/auth/auth", query: {} });
    if (typeof appInstance.onShow === "function") appInstance.onShow({ path: "pages/auth/auth" });
    var store = requireModule("utils/native-store", "runtime");
    var state = store.readState();
    var firstRoute = state && state.user && state.user.loggedIn ? "pages/index/index" : "pages/auth/auth";
    navigate("reLaunch", "/" + firstRoute);
    var boot = document.getElementById("zx-boot");
    if (boot) boot.remove();
    window.__ZX_APP_READY__ = {
      version: bundle.version,
      routes: bundle.routes.length,
      route: currentRoute
    };
    console.log("ZX_APP ready", JSON.stringify(window.__ZX_APP_READY__));
  }

  window.__ZX_APP__ = {
    navigate: navigate,
    routes: bundle.routes.slice(),
    getCurrentRoute: function () { return currentRoute; },
    getLastNavigationError: function () { return lastNavigationError; },
    canGoBack: function () { return navigationStack.length > 1; },
    handleBack: function () {
      if (modalStack.length) {
        var modal = modalStack.pop();
        if (modal) modal.remove();
        return true;
      }
      return window.__ZX_APP__.goBack();
    },
    goBack: function () {
      if (navigationStack.length <= 1) return false;
      navigate("navigateBack", "1");
      return true;
    },
    runtime: "miniprogram-same-source"
  };

  try {
    bootstrap();
  } catch (error) {
    reportError(error, "bootstrap");
  }
})();

