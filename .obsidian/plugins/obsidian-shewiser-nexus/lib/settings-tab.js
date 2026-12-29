"use strict";

function createSettingsTab({ PluginSettingTab, Setting, Notice }) {
  return class NexusSettingsTab extends PluginSettingTab {
    constructor(app, plugin) {
      super(app, plugin);
      this.plugin = plugin;
      this.modelCapabilitiesText = "";
    }

    display() {
      const { containerEl } = this;
      containerEl.empty();
      containerEl.addClass("nexus-settings");

      containerEl.createEl("h2", { text: "Shewiser Nexus — AI Providers & Local LLMs" });

      const s = this.plugin.store.settings;
      const activeProvider = this.plugin.getActiveProvider ? this.plugin.getActiveProvider() : (s.provider || "antigravity");
      const isAgy = activeProvider === "antigravity";

      const addSecretInput = (setting, { placeholder, keyName, onClear }) => {
        const sv = this.plugin.secretVault;
        const hasSaved = Boolean(sv?.has?.(keyName) || String(s[keyName] || "").trim());
        const storageLabel = sv?.isSecure?.() ? sv.backendName() : "data.json (chmod 600)";
        let inputRef = null;
        setting.addText((text) => {
          inputRef = text.inputEl;
          inputRef.type = "password";
          inputRef.autocomplete = "off";
          text
            .setPlaceholder(hasSaved ? `Saved in ${storageLabel} (enter to replace)` : placeholder)
            .setValue("");
        });
        setting.addButton((btn) =>
          btn.setButtonText("Save Key").onClick(async () => {
            const val = (inputRef?.value || "").trim();
            if (!val) {
              new Notice("Enter a key first.");
              return;
            }
            try {
              if (sv?.isSecure?.()) {
                sv.set(keyName, val);
                s[keyName] = "";
              } else {
                s[keyName] = val;
              }
              await this.plugin.persistStore();
              new Notice(`API key saved securely in ${storageLabel}.`);
              this.display();
            } catch (err) {
              new Notice(`Could not save key: ${err?.message || err}`);
            }
          })
        );
        if (hasSaved) {
          setting.addButton((btn) =>
            btn.setButtonText("Clear").onClick(async () => {
              sv?.delete?.(keyName);
              s[keyName] = "";
              await this.plugin.persistStore();
              if (typeof onClear === "function") onClear();
              new Notice("API key removed from Keychain.");
              this.display();
            })
          );
        }
      };

      new Setting(containerEl)
        .setName("Active AI Provider")
        .setDesc("Switch between Antigravity CLI, offline local LLMs (Ollama, LM Studio, llama.cpp, MLX), OpenRouter, or any custom OpenAI-compatible API.")
        .addDropdown((dd) => {
          dd.addOption("antigravity", "Antigravity CLI (agy)");
          dd.addOption("ollama", "Local Ollama (offline)");
          dd.addOption("local-openai", "Local OpenAI-Compatible (LM Studio / llama.cpp / MLX)");
          dd.addOption("openrouter", "OpenRouter (cloud API)");
          dd.addOption("custom-api", "Custom OpenAI-Compatible API (OpenAI, Groq, DeepSeek…)");
          dd.setValue(activeProvider);
          dd.onChange(async (val) => {
            await this.plugin.switchProvider(val);
            this.display();
          });
        });

      if (isAgy) {
        containerEl.createEl("h3", { text: "Google Antigravity (agy)" });

        new Setting(containerEl)
          .setName("agy Binary Path")
          .setDesc("Leave blank to auto-detect (~/.local/bin/agy, Homebrew, or PATH).")
          .addText((text) =>
            text
              .setPlaceholder("~/.local/bin/agy (auto-detect)")
              .setValue(s.agyPath || "")
              .onChange(async (val) => {
                s.agyPath = val.trim();
                await this.plugin.persistStore();
              })
          )
          .addButton((btn) =>
            btn.setButtonText("Test Connection").onClick(async () => {
              btn.setDisabled(true);
              btn.setButtonText("Checking…");
              const res = await this.plugin.agyClient.testConnection({ forceRefresh: true });
              btn.setDisabled(false);
              btn.setButtonText("Test Connection");
              if (res.ok) {
                new Notice(`Antigravity ready: ${res.account || "signed in"} (${res.models.length} model(s), ${res.latencyMs}ms).`);
                await this.plugin.refreshModels({ silent: true });
                this.display();
              } else {
                new Notice(`Antigravity unavailable: ${res.error}`);
              }
            })
          );

        const agyModelSetting = new Setting(containerEl)
          .setName("Active Antigravity Model")
          .setDesc(this.plugin.agyAccount ? `${this.plugin.agyAccount} · Discovered via \`agy models\`.` : "Discovered dynamically via `agy models`.");

        agyModelSetting.addDropdown((dd) => {
          const models = this.plugin.availableModels || [];
          const cur = s.agyModel || "gemini-helium-low";
          if (!models.length) {
            dd.addOption(cur, cur);
          } else {
            for (const m of models) {
              dd.addOption(m.name, m.displayName || m.name);
            }
            if (cur && !models.some((m) => m.name === cur)) {
              dd.addOption(cur, `${cur} (custom)`);
            }
          }
          dd.setValue(cur);
          dd.onChange(async (val) => {
            await this.plugin.setActiveModelName(val);
          });
        });

        agyModelSetting.addButton((btn) =>
          btn.setButtonText("Refresh").onClick(async () => {
            await this.plugin.refreshModels();
            this.display();
          })
        );

        new Setting(containerEl)
          .setName("Reasoning Effort (--effort)")
          .setDesc("Default is low for fast, lightweight replies with agy.")
          .addDropdown((dd) => {
            dd.addOption("low", "low (default)");
            dd.addOption("medium", "medium");
            dd.addOption("high", "high");
            dd.addOption("xhigh", "xhigh");
            dd.setValue(s.agyEffort || "low");
            dd.onChange(async (val) => {
              s.agyEffort = val;
              this.plugin.agyClient?.shutdownWarmSession?.();
              await this.plugin.persistStore();
            });
          });

        new Setting(containerEl)
          .setName("Agent Execution Mode")
          .setDesc("Controls how agy handles edits and commands. `plan` is read-only; `auto` lets agy reason and use tools safely.")
          .addDropdown((dd) => {
            dd.addOption("auto", "auto (recommended)");
            dd.addOption("accept-edits", "accept-edits");
            dd.addOption("plan", "plan (read-only)");
            dd.setValue(s.agyMode || "auto");
            dd.onChange(async (val) => {
              s.agyMode = val;
              this.plugin.agyClient?.shutdownWarmSession?.();
              await this.plugin.persistStore();
            });
          });

        new Setting(containerEl)
          .setName("Antigravity Request Timeout (ms)")
          .setDesc("Max time per turn (multi-step web/vault tasks can take longer than local replies).")
          .addText((text) =>
            text.setValue(String(s.agyTimeoutMs || 180000)).onChange(async (val) => {
              const n = parseInt(val, 10);
              if (!Number.isNaN(n) && n >= 15000 && n <= 900000) {
                s.agyTimeoutMs = n;
                await this.plugin.persistStore();
              }
            })
          );

        new Setting(containerEl)
          .setName("Run in Terminal Sandbox")
          .setDesc("Passes `--sandbox` to agy to restrict shell commands inside the OS sandbox.")
          .addToggle((tg) =>
            tg.setValue(Boolean(s.agySandbox)).onChange(async (val) => {
              s.agySandbox = val;
              this.plugin.agyClient?.shutdownWarmSession?.();
              await this.plugin.persistStore();
            })
          );

        new Setting(containerEl)
          .setName("Auto-Approve Tool Permissions (Advanced)")
          .setDesc("Passes `--dangerously-skip-permissions` to agy for full autonomous execution inside your vault. Keep OFF unless you want unattended file/command actions.")
          .addToggle((tg) =>
            tg.setValue(Boolean(s.agySkipPermissions)).onChange(async (val) => {
              s.agySkipPermissions = val;
              this.plugin.agyClient?.shutdownWarmSession?.();
              await this.plugin.persistStore();
            })
          );
      }

      if (activeProvider === "openrouter") {
        containerEl.createEl("h3", { text: "OpenRouter (Cloud API)" });
        const privacyNote = containerEl.createDiv({ cls: "nexus-privacy-note" });
        privacyNote.textContent = "Remote API mode: attached notes and context outside protected folders (Vault/) are sent to OpenRouter. Vault/ remains strictly blocked.";

        const keySetting = new Setting(containerEl)
          .setName("OpenRouter API Key")
          .setDesc(
            this.plugin.secretVault?.isSecure?.()
              ? `Encrypted in ${this.plugin.secretVault.backendName()} (never written plaintext to data.json or prompts). Get a key at openrouter.ai/keys.`
              : "Stored with owner-only file permissions (0600) and never injected into prompts."
          );
        addSecretInput(keySetting, {
          placeholder: "sk-or-v1-…",
          keyName: "openrouterApiKey"
        });

        new Setting(containerEl)
          .setName("OpenRouter Base URL")
          .setDesc("Default: https://openrouter.ai/api/v1")
          .addText((text) =>
            text
              .setPlaceholder("https://openrouter.ai/api/v1")
              .setValue(s.openrouterBaseUrl || "https://openrouter.ai/api/v1")
              .onChange(async (val) => {
                s.openrouterBaseUrl = val.trim() || "https://openrouter.ai/api/v1";
                await this.plugin.persistStore();
              })
          )
          .addButton((btn) =>
            btn.setButtonText("Test Connection").onClick(async () => {
              btn.setDisabled(true);
              btn.setButtonText("Testing…");
              const res = await this.plugin.openrouterClient.testConnection();
              btn.setDisabled(false);
              btn.setButtonText("Test Connection");
              if (res.ok) {
                new Notice(`OpenRouter connected (${res.models.length} model(s), ${res.latencyMs}ms).`);
                await this.plugin.refreshModels({ silent: true });
                this.display();
              } else {
                new Notice(`OpenRouter error: ${res.error}`);
              }
            })
          );

        const orModelSetting = new Setting(containerEl)
          .setName("OpenRouter Model ID")
          .setDesc("Pick from discovered models or type any exact OpenRouter slug (e.g., anthropic/claude-sonnet-4, google/gemini-2.5-flash, deepseek/deepseek-r1:free).");
        orModelSetting.addText((text) =>
          text
            .setPlaceholder("anthropic/claude-sonnet-4")
            .setValue(s.openrouterModel || "")
            .onChange(async (val) => {
              s.openrouterModel = val.trim();
              await this.plugin.persistStore();
              this.plugin.refreshView();
            })
        );
        orModelSetting.addButton((btn) =>
          btn.setButtonText("Fetch Models").onClick(async () => {
            await this.plugin.refreshModels();
            this.display();
          })
        );

        const orModels = this.plugin.availableModels || [];
        if (orModels.length > 0) {
          new Setting(containerEl)
            .setName("Quick Pick from OpenRouter Catalog")
            .setDesc(`Showing first ${Math.min(80, orModels.length)} of ${orModels.length} models. Use Command Palette "Switch AI model" to fuzzy-search all.`)
            .addDropdown((dd) => {
              const cur = s.openrouterModel || "";
              if (cur && !orModels.slice(0, 80).some((m) => m.name === cur)) {
                dd.addOption(cur, cur);
              }
              for (const m of orModels.slice(0, 80)) {
                dd.addOption(m.name, m.displayName || m.name);
              }
              if (cur) dd.setValue(cur);
              dd.onChange(async (val) => {
                await this.plugin.setActiveModelName(val);
                this.display();
              });
            });
        }
      }

      if (activeProvider === "local-openai") {
        containerEl.createEl("h3", { text: "Local OpenAI-Compatible Server" });
        const presets = this.plugin.API_PRESETS || {};
        const presetRow = containerEl.createDiv({ cls: "nexus-preset-row" });
        presetRow.createSpan({ text: "Presets:", cls: "nexus-preset-label" });
        for (const key of ["lmstudio", "llamacpp", "vllm", "ollamaV1"]) {
          const p = presets[key];
          if (!p) continue;
          const b = presetRow.createEl("button", { text: p.name, cls: "nexus-mini-btn" });
          b.addEventListener("click", async () => {
            s.localOpenAiUrl = p.baseUrl;
            await this.plugin.persistStore();
            await this.plugin.refreshModels({ silent: true });
            this.display();
          });
        }

        new Setting(containerEl)
          .setName("Local Server Endpoint URL")
          .setDesc("Strictly local-only (localhost, 127.0.0.1, or [::1]). Never sends notes externally.")
          .addText((text) =>
            text
              .setPlaceholder("http://localhost:1234/v1")
              .setValue(s.localOpenAiUrl || "http://localhost:1234/v1")
              .onChange(async (val) => {
                s.localOpenAiUrl = val.trim() || "http://localhost:1234/v1";
                await this.plugin.persistStore();
              })
          )
          .addButton((btn) =>
            btn.setButtonText("Test Connection").onClick(async () => {
              btn.setDisabled(true);
              btn.setButtonText("Testing…");
              const res = await this.plugin.localOpenAiClient.testConnection();
              btn.setDisabled(false);
              btn.setButtonText("Test Connection");
              if (res.ok) {
                new Notice(`Local server ready (${res.models.length} model(s), ${res.latencyMs}ms).`);
                await this.plugin.refreshModels({ silent: true });
                this.display();
              } else {
                new Notice(`Local server unavailable: ${res.error}`);
              }
            })
          );

        const localKeySetting = new Setting(containerEl)
          .setName("Optional Local API Key")
          .setDesc("Leave blank unless your local server requires a bearer token (stored in macOS Keychain when set).");
        addSecretInput(localKeySetting, {
          placeholder: "Optional token",
          keyName: "localOpenAiApiKey"
        });

        const localModelSetting = new Setting(containerEl)
          .setName("Local Model ID")
          .setDesc("Type a model ID or click Fetch Models.");
        localModelSetting.addText((text) =>
          text
            .setPlaceholder("loaded-model-id")
            .setValue(s.localOpenAiModel || "")
            .onChange(async (val) => {
              s.localOpenAiModel = val.trim();
              await this.plugin.persistStore();
              this.plugin.refreshView();
            })
        );
        localModelSetting.addButton((btn) =>
          btn.setButtonText("Fetch Models").onClick(async () => {
            await this.plugin.refreshModels();
            this.display();
          })
        );

        const localModels = this.plugin.availableModels || [];
        if (localModels.length > 0) {
          new Setting(containerEl)
            .setName("Pick Loaded Local Model")
            .addDropdown((dd) => {
              const cur = s.localOpenAiModel || "";
              if (cur && !localModels.some((m) => m.name === cur)) {
                dd.addOption(cur, cur);
              }
              for (const m of localModels) {
                dd.addOption(m.name, m.displayName || m.name);
              }
              if (cur) dd.setValue(cur);
              dd.onChange(async (val) => {
                await this.plugin.setActiveModelName(val);
                this.display();
              });
            });
        }
      }

      if (activeProvider === "custom-api") {
        containerEl.createEl("h3", { text: "Custom OpenAI-Compatible API" });
        const privacyNote = containerEl.createDiv({ cls: "nexus-privacy-note" });
        privacyNote.textContent = "Notes outside protected folders (Vault/) are sent to the endpoint you configure below. Vault/ remains strictly blocked.";

        const presets = this.plugin.API_PRESETS || {};
        const presetRow = containerEl.createDiv({ cls: "nexus-preset-row" });
        presetRow.createSpan({ text: "Presets:", cls: "nexus-preset-label" });
        for (const key of ["openai", "groq", "deepseek", "together", "mistral"]) {
          const p = presets[key];
          if (!p) continue;
          const b = presetRow.createEl("button", { text: p.name, cls: "nexus-mini-btn" });
          b.addEventListener("click", async () => {
            s.customApiName = p.name;
            s.customApiBaseUrl = p.baseUrl;
            if (!s.customApiModel) s.customApiModel = p.modelPlaceholder;
            await this.plugin.persistStore();
            this.plugin.refreshView();
            this.display();
          });
        }

        new Setting(containerEl)
          .setName("Provider Display Name")
          .setDesc("Shown in the sidebar badge (e.g., OpenAI, Groq, DeepSeek, LiteLLM).")
          .addText((text) =>
            text
              .setPlaceholder("Custom API")
              .setValue(s.customApiName || "Custom API")
              .onChange(async (val) => {
                s.customApiName = val.trim() || "Custom API";
                await this.plugin.persistStore();
                this.plugin.refreshView();
              })
          );

        new Setting(containerEl)
          .setName("API Base URL")
          .setDesc("Any OpenAI-compatible base URL ending in /v1 (e.g., https://api.groq.com/openai/v1).")
          .addText((text) =>
            text
              .setPlaceholder("https://api.openai.com/v1")
              .setValue(s.customApiBaseUrl || "")
              .onChange(async (val) => {
                s.customApiBaseUrl = val.trim();
                await this.plugin.persistStore();
              })
          )
          .addButton((btn) =>
            btn.setButtonText("Test Connection").onClick(async () => {
              btn.setDisabled(true);
              btn.setButtonText("Testing…");
              const res = await this.plugin.customApiClient.testConnection();
              btn.setDisabled(false);
              btn.setButtonText("Test Connection");
              if (res.ok) {
                new Notice(`API connected (${res.models.length} model(s), ${res.latencyMs}ms).`);
                await this.plugin.refreshModels({ silent: true });
                this.display();
              } else {
                new Notice(`API error: ${res.error}`);
              }
            })
          );

        const customKeySetting = new Setting(containerEl)
          .setName("API Key")
          .setDesc(
            this.plugin.secretVault?.isSecure?.()
              ? `Encrypted in ${this.plugin.secretVault.backendName()} (optional for keyless self-hosted proxies).`
              : "Bearer token (optional for keyless self-hosted proxies)."
          );
        addSecretInput(customKeySetting, {
          placeholder: "sk-…",
          keyName: "customApiKey"
        });

        const customModelSetting = new Setting(containerEl)
          .setName("Model ID")
          .setDesc("Exact model identifier expected by the API.");
        customModelSetting.addText((text) =>
          text
            .setPlaceholder("gpt-4o-mini")
            .setValue(s.customApiModel || "")
            .onChange(async (val) => {
              s.customApiModel = val.trim();
              await this.plugin.persistStore();
              this.plugin.refreshView();
            })
        );
        customModelSetting.addButton((btn) =>
          btn.setButtonText("Fetch Models").onClick(async () => {
            await this.plugin.refreshModels();
            this.display();
          })
        );

        const customModels = this.plugin.availableModels || [];
        if (customModels.length > 0) {
          new Setting(containerEl)
            .setName("Pick Discovered Model")
            .addDropdown((dd) => {
              const cur = s.customApiModel || "";
              if (cur && !customModels.slice(0, 80).some((m) => m.name === cur)) {
                dd.addOption(cur, cur);
              }
              for (const m of customModels.slice(0, 80)) {
                dd.addOption(m.name, m.displayName || m.name);
              }
              if (cur) dd.setValue(cur);
              dd.onChange(async (val) => {
                await this.plugin.setActiveModelName(val);
                this.display();
              });
            });
        }
      }

      if (activeProvider === "openrouter" || activeProvider === "local-openai" || activeProvider === "custom-api") {
        new Setting(containerEl)
          .setName("API Request Timeout (ms)")
          .setDesc("Max time per API turn before aborting.")
          .addText((text) =>
            text.setValue(String(s.apiTimeoutMs || 90000)).onChange(async (val) => {
              const n = parseInt(val, 10);
              if (!Number.isNaN(n) && n >= 5000 && n <= 600000) {
                s.apiTimeoutMs = n;
                await this.plugin.persistStore();
              }
            })
          );
      }

      containerEl.createEl("h3", { text: "Privacy & Protected Folder Lock" });

      new Setting(containerEl)
        .setName("Lock Protected Folders in Obsidian")
        .setDesc("Requires a passcode to view notes inside protected folders. Protected folders are also strictly excluded from AI indexing, memory, and Antigravity.")
        .addToggle((tg) =>
          tg.setValue(s.vaultLockEnabled !== false).onChange(async (val) => {
            s.vaultLockEnabled = val;
            await this.plugin.persistStore();
            this.plugin.vaultLock?.refreshAllLeaves();
            this.plugin.vaultLock?.decorateFileExplorer();
          })
        )
        .addButton((btn) =>
          btn.setButtonText("Lock Now").onClick(() => {
            this.plugin.vaultLock?.lock({ notify: true });
          })
        );

      new Setting(containerEl)
        .setName("Protected Folder(s)")
        .setDesc("Comma-separated vault-relative folder names never checked by AI and locked with a passcode (default: Vault).")
        .addText((text) =>
          text
            .setPlaceholder("Vault")
            .setValue((Array.isArray(s.protectedFolders) ? s.protectedFolders : ["Vault"]).join(", "))
            .onChange(async (val) => {
              const list = val.split(/[,\n]+/).map((x) => x.trim().replace(/^\/+|\/+$/g, "")).filter(Boolean);
              s.protectedFolders = list.length ? list : ["Vault"];
              await this.plugin.persistStore();
              this.plugin.retriever?.index?.purgeProtectedPaths();
              this.plugin.intelligence?.purgeProtectedPaths();
              this.plugin.vaultLock?.refreshAllLeaves();
              this.plugin.vaultLock?.decorateFileExplorer();
            })
        );

      new Setting(containerEl)
        .setName("Auto-Lock After Idle (minutes)")
        .setDesc("Automatically re-locks protected folders after inactivity (unlock state is never saved to disk).")
        .addText((text) =>
          text.setValue(String(s.vaultLockAutoLockMinutes || 5)).onChange(async (val) => {
            const n = parseInt(val, 10);
            if (!Number.isNaN(n) && n >= 1 && n <= 120) {
              s.vaultLockAutoLockMinutes = n;
              await this.plugin.persistStore();
            }
          })
        );

      let newPass = "";
      new Setting(containerEl)
        .setName(this.plugin.vaultLock?.hasPasscode() ? "Change Folder Passcode" : "Set Folder Passcode")
        .setDesc("Stored locally as a salted scrypt hash (never plaintext). Minimum 4 characters.")
        .addText((text) => {
          text.inputEl.type = "password";
          text.setPlaceholder("New passcode…").onChange((val) => {
            newPass = val;
          });
        })
        .addButton((btn) =>
          btn.setButtonText("Save Passcode").onClick(async () => {
            if (!newPass || newPass.length < 4) {
              new Notice("Passcode must be at least 4 characters.");
              return;
            }
            try {
              await this.plugin.vaultLock.setPasscode(newPass);
              newPass = "";
              new Notice("Folder passcode updated (notes will encrypt under the new passcode on lock).");
              this.display();
            } catch (err) {
              new Notice(err?.message || String(err));
            }
          })
        );

      containerEl.createEl("h3", { text: "Local Ollama Settings" });

      new Setting(containerEl)
        .setName("Local Ollama Endpoint")
        .setDesc("Strictly local-only by policy (localhost, 127.0.0.1, or [::1]). Never transmits notes externally.")
        .addText((text) =>
          text
            .setPlaceholder("http://localhost:11434")
            .setValue(s.ollamaUrl)
            .onChange(async (val) => {
              s.ollamaUrl = val.trim() || "http://localhost:11434";
              await this.plugin.persistStore();
            })
        )
        .addButton((btn) =>
          btn.setButtonText("Test Connection").onClick(async () => {
            btn.setDisabled(true);
            btn.setButtonText("Testing…");
            const res = await this.plugin.ollamaClient.testConnection();
            btn.setDisabled(false);
            btn.setButtonText("Test Connection");
            if (res.ok) {
              new Notice(`Connected to Ollama (${res.models.length} model(s), ${res.latencyMs}ms).`);
              if (!isAgy) await this.plugin.refreshModels({ silent: true });
              this.display();
            } else {
              new Notice(`Ollama offline: ${res.error}`);
            }
          })
        );

      const modelSetting = new Setting(containerEl)
        .setName("Active Ollama Model")
        .setDesc(this.modelCapabilitiesText || "Discovered dynamically via /api/tags.");

      modelSetting.addDropdown((dd) => {
        const models = !isAgy ? (this.plugin.availableModels || []) : [];
        if (!models.length) {
          dd.addOption(s.model || "", s.model || "(switch to Ollama or click Refresh)");
        } else {
          for (const m of models) {
            dd.addOption(m.name, `${m.name}${m.details?.parameter_size ? ` (${m.details.parameter_size})` : ""}`);
          }
          if (s.model && !models.some((m) => m.name === s.model)) {
            dd.addOption(s.model, `${s.model} (not installed)`);
          }
        }
        dd.setValue(s.model || (models[0]?.name || ""));
        dd.onChange(async (val) => {
          s.model = val;
          await this.plugin.persistStore();
          this.plugin.refreshView();
        });
      });

      modelSetting.addButton((btn) =>
        btn.setButtonText("Refresh").onClick(async () => {
          if (!isAgy) await this.plugin.refreshModels();
          if (s.model) {
            try {
              const info = await this.plugin.ollamaClient.inspectModel(s.model);
              if (info) {
                this.modelCapabilitiesText = `Family: ${info.family} · Size: ${info.parameterSize || "?"} · Context: ${info.contextLength || "?"} · Capabilities: ${info.capabilities.join(", ") || "completion"}`;
              }
            } catch {
              this.modelCapabilitiesText = "Could not inspect model capabilities.";
            }
          }
          this.display();
        })
      );

      new Setting(containerEl)
        .setName("Temperature")
        .setDesc("Lower values (0.1–0.4) keep vault analysis grounded; higher values increase creativity.")
        .addSlider((sl) =>
          sl
            .setLimits(0, 1.2, 0.05)
            .setValue(s.temperature)
            .setDynamicTooltip()
            .onChange(async (val) => {
              s.temperature = val;
              await this.plugin.persistStore();
            })
        );

      new Setting(containerEl)
        .setName("Context Window (num_ctx)")
        .setDesc("Token window requested from Ollama.")
        .addText((text) =>
          text.setValue(String(s.numCtx)).onChange(async (val) => {
            const n = parseInt(val, 10);
            if (!Number.isNaN(n) && n >= 512 && n <= 131072) {
              s.numCtx = n;
              await this.plugin.persistStore();
            }
          })
        );

      new Setting(containerEl)
        .setName("Max Output Tokens (num_predict)")
        .setDesc("Generation token limit per response.")
        .addText((text) =>
          text.setValue(String(s.maxTokens)).onChange(async (val) => {
            const n = parseInt(val, 10);
            if (!Number.isNaN(n) && n >= 64 && n <= 32768) {
              s.maxTokens = n;
              await this.plugin.persistStore();
            }
          })
        );

      new Setting(containerEl)
        .setName("Request Timeout (ms)")
        .setDesc("Abort hung local requests after this duration.")
        .addText((text) =>
          text.setValue(String(s.timeoutMs)).onChange(async (val) => {
            const n = parseInt(val, 10);
            if (!Number.isNaN(n) && n >= 5000 && n <= 600000) {
              s.timeoutMs = n;
              await this.plugin.persistStore();
            }
          })
        );

      new Setting(containerEl)
        .setName("Stream Responses")
        .setDesc("Render Markdown tokens incrementally as Ollama generates them.")
        .addToggle((tg) =>
          tg.setValue(s.stream).onChange(async (val) => {
            s.stream = val;
            await this.plugin.persistStore();
          })
        );

      new Setting(containerEl)
        .setName("Enable Model Thinking Trace")
        .setDesc("For reasoning models like Qwen3.5. Off = fast direct replies (~0.5–2s on CPU); On = streams collapsible reasoning trace.")
        .addToggle((tg) =>
          tg.setValue(Boolean(s.enableThinking)).onChange(async (val) => {
            s.enableThinking = val;
            await this.plugin.persistStore();
            this.plugin.refreshView();
          })
        );

      new Setting(containerEl)
        .setName("CPU / Memory Keep-Alive")
        .setDesc("How long Ollama keeps weights loaded in RAM after generation completes. Shorter frees RAM/CPU faster.")
        .addDropdown((dd) => {
          dd.addOption("0", "Unload immediately (0s)");
          dd.addOption("1m", "1 minute");
          dd.addOption("2m", "2 minutes (Recommended)");
          dd.addOption("5m", "5 minutes (Ollama default)");
          dd.setValue(s.keepAlive || "2m");
          dd.onChange(async (val) => {
            s.keepAlive = val;
            await this.plugin.persistStore();
          });
        })
        .addButton((btn) =>
          btn.setButtonText("Unload Model Now").onClick(async () => {
            await this.plugin.restOllamaModel();
          })
        );

      new Setting(containerEl)
        .setName("Auto-Attach Relevant Context on Send")
        .setDesc("When no chips are manually attached, automatically include active note/selection and top BM25 vault hits as inspectable context.")
        .addToggle((tg) =>
          tg.setValue(s.autoContext !== false).onChange(async (val) => {
            s.autoContext = val;
            await this.plugin.persistStore();
          })
        );

      new Setting(containerEl)
        .setName("Truth-Seeking & Independent Reasoning")
        .setDesc("Encourages Nexus to separate facts from assumptions and respectfully challenge flawed reasoning.")
        .addToggle((tg) =>
          tg.setValue(s.truthSeekingMode !== false).onChange(async (val) => {
            s.truthSeekingMode = val;
            await this.plugin.persistStore();
          })
        );

      new Setting(containerEl)
        .setName("Proactive Task & Deadline Continuity")
        .setDesc("Surface gentle reminders in the Nexus header for unfinished tasks or approaching deadlines.")
        .addToggle((tg) =>
          tg.setValue(s.proactiveContinuity !== false).onChange(async (val) => {
            s.proactiveContinuity = val;
            await this.plugin.persistStore();
            this.plugin.getNexusView()?.renderContinuityBar?.();
          })
        );

      new Setting(containerEl)
        .setName("Personal Intelligence & Lifecycle Inspector")
        .setDesc("Inspect, approve, edit, or delete extracted memories, evolving personality patterns, decisions, tasks, and session state.")
        .addButton((btn) =>
          btn.setButtonText("Open Inspector").onClick(() => {
            this.plugin.openIntelligenceInspector();
          })
        );

      new Setting(containerEl)
        .setName("Vault Retrieval Limit")
        .setDesc("Maximum retrieved notes attached per vault search query.")
        .addSlider((sl) =>
          sl
            .setLimits(1, 10, 1)
            .setValue(s.maxRetrievedNotes)
            .setDynamicTooltip()
            .onChange(async (val) => {
              s.maxRetrievedNotes = val;
              await this.plugin.persistStore();
            })
        );

      new Setting(containerEl)
        .setName("Enhanced Text Drag-and-Drop")
        .setDesc("Portable text dragging across Obsidian, Nexus composer, and macOS apps (preserves native move when modifier is not held).")
        .addToggle((tg) =>
          tg.setValue(s.enhanceDragDrop).onChange(async (val) => {
            s.enhanceDragDrop = val;
            await this.plugin.persistStore();
          })
        );

      new Setting(containerEl)
        .setName("Copy-Drag Modifier Key (macOS)")
        .setDesc("Modifier held during drag to force copy semantics without deleting source text.")
        .addDropdown((dd) => {
          dd.addOption("cmd-or-alt", "Command (⌘) or Option (⌥) — recommended");
          dd.addOption("cmd", "Command (⌘) only");
          dd.addOption("cmd-alt", "Command + Option (⌘⌥) only");
          dd.addOption("alt", "Option (⌥) only (native macOS default)");
          dd.setValue(s.copyDragModifier || "cmd-or-alt");
          dd.onChange(async (val) => {
            s.copyDragModifier = val;
            await this.plugin.persistStore();
          });
        });

      new Setting(containerEl)
        .setName("Contextual Selection Toolbar")
        .setDesc("Show floating AI quick-actions bar near selected text.")
        .addToggle((tg) =>
          tg.setValue(s.showSelectionToolbar).onChange(async (val) => {
            s.showSelectionToolbar = val;
            await this.plugin.persistStore();
          })
        );

      new Setting(containerEl)
        .setName("Smooth Character-by-Character Typing Animation")
        .setDesc("Animate approved AI insertions grapheme-by-grapheme inside the editor with pause/cancel controls.")
        .addToggle((tg) =>
          tg.setValue(s.animateTyping !== false).onChange(async (val) => {
            s.animateTyping = val;
            await this.plugin.persistStore();
          })
        );

      new Setting(containerEl)
        .setName("Typing Animation Speed (chars/sec)")
        .setDesc("Speed of character-by-character editor insertion (40–400 cps).")
        .addSlider((sl) =>
          sl
            .setLimits(40, 400, 10)
            .setValue(s.typingSpeedCps || 120)
            .setDynamicTooltip()
            .onChange(async (val) => {
              s.typingSpeedCps = val;
              await this.plugin.persistStore();
            })
        );

      containerEl.createEl("h3", { text: "Personality & About You" });

      new Setting(containerEl)
        .setName("Assistant Tone")
        .setDesc("Sets how Nexus talks across every provider (OpenRouter, Ollama, Local API, Custom API, and Antigravity).")
        .addDropdown((dd) => {
          dd.addOption("grounded", "Grounded Partner (warm, sharp, direct)");
          dd.addOption("concise", "Ultra-Concise Tactical (tight bullets)");
          dd.addOption("coach", "Calm Coach (pacing & first steps)");
          dd.addOption("strict", "Direct Reviewer (high standards)");
          dd.setValue(s.assistantTone || "grounded");
          dd.onChange(async (val) => {
            s.assistantTone = val;
            await this.plugin.persistStore();
          });
        });

      new Setting(containerEl)
        .setName("About You (Personal Context)")
        .setDesc("Shared with every provider so Nexus knows your style and goals. Pre-seeded from your vault — feel free to paste extra context from Google Gemini or Antigravity here (never include API keys or Vault/ secrets).")
        .addTextArea((ta) => {
          ta.inputEl.rows = 5;
          ta.inputEl.style.width = "100%";
          ta.setPlaceholder("Your background, study/coding focus, communication preferences…")
            .setValue(s.userPersona || "")
            .onChange(async (val) => {
              s.userPersona = val;
              await this.plugin.persistStore();
            });
        });

      containerEl.createEl("h3", { text: "Tools & Tool-Calling" });

      new Setting(containerEl)
        .setName("Enable Built-in Vault & Utility Tools")
        .setDesc("Gives Ollama, Local API, OpenRouter, and Custom API models safe read-only tools: vault_search, vault_read_note, vault_list_files, vault_get_links, vault_get_open_tasks, get_datetime, and calculate. Strictly blocks Vault/, .obsidian/, and data.json.")
        .addToggle((tg) =>
          tg.setValue(s.enableBuiltinTools !== false).onChange(async (val) => {
            s.enableBuiltinTools = val;
            await this.plugin.persistStore();
          })
        );

      new Setting(containerEl)
        .setName("Enable Safe Write-Proposal Tools")
        .setDesc("Allows tool-calling models to propose Daily Note appends, new notes, and targeted edits. Always opens a diff/create preview — never writes silently.")
        .addToggle((tg) =>
          tg.setValue(s.enableWriteProposalTools !== false).onChange(async (val) => {
            s.enableWriteProposalTools = val;
            await this.plugin.persistStore();
          })
        );

      new Setting(containerEl)
        .setName("Max Tool-Calling Steps per Turn")
        .setDesc("Limits multi-step tool loops (default 6; lower for slower local models).")
        .addSlider((sl) =>
          sl
            .setLimits(2, 12, 1)
            .setValue(s.maxToolSteps || 6)
            .setDynamicTooltip()
            .onChange(async (val) => {
              s.maxToolSteps = val;
              await this.plugin.persistStore();
            })
        );

      containerEl.createEl("h3", { text: "Modular Browser & MCP Integration" });

      new Setting(containerEl)
        .setName("Enable Browser Tools for Local AI")
        .setDesc("Expose selected browser/MCP tools dynamically to tool-capable Ollama models on web/research prompts.")
        .addToggle((tg) =>
          tg.setValue(s.enableBrowserTools !== false).onChange(async (val) => {
            s.enableBrowserTools = val;
            await this.plugin.persistStore();
          })
        );

      new Setting(containerEl)
        .setName("Preferred Browser Backend")
        .setDesc("Brave Headless CDP runs natively on Intel macOS (isolated temp profiles). Blood Browser connects via MCP when a compatible runtime is installed.")
        .addDropdown((dd) => {
          dd.addOption("brave-cdp", "Brave Headless CDP (Native Intel x86_64)");
          dd.addOption("blood-mcp", "Blood Browser MCP (External / Docker)");
          dd.setValue(s.browserBackend || "brave-cdp");
          dd.onChange(async (val) => {
            s.browserBackend = val;
            await this.plugin.persistStore();
            this.display();
          });
        })
        .addButton((btn) =>
          btn.setButtonText("Close All Sessions").onClick(async () => {
            await this.plugin.browserManager?.shutdownAll();
            new Notice("Closed active browser sessions and cleaned temporary profiles.");
          })
        );

      if ((s.browserBackend || "brave-cdp") === "brave-cdp") {
        new Setting(containerEl)
          .setName("Brave Executable Path")
          .setDesc("Path to native Brave binary launched with --headless=new and a wiped temporary --user-data-dir.")
          .addText((text) =>
            text
              .setValue(s.braveExecutablePath || "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser")
              .onChange(async (val) => {
                s.braveExecutablePath = val.trim();
                await this.plugin.persistStore();
              })
          )
          .addButton((btn) =>
            btn.setButtonText("Test Brave CDP").onClick(async () => {
              btn.setDisabled(true);
              btn.setButtonText("Testing…");
              try {
                const t0 = Date.now();
                const session = await this.plugin.browserManager.braveBackend.ensureSession("settings-test");
                const evalRes = await this.plugin.browserManager.braveBackend.execute("browser_scroll", { x: 0, y: 0 }, { sessionId: "settings-test" });
                await this.plugin.browserManager.braveBackend.closeSession("settings-test");
                new Notice(`Brave CDP ready (${Date.now() - t0}ms, port ${session.port}). ${evalRes.ok ? "OK" : ""}`);
              } catch (err) {
                new Notice(`Brave CDP test failed: ${err?.message || err}`);
              } finally {
                btn.setDisabled(false);
                btn.setButtonText("Test Brave CDP");
              }
            })
          );
      } else {
        new Setting(containerEl)
          .setName("Blood Browser MCP Transport")
          .setDesc("Connect directly to Blood Browser's built-in MCP server (stdio or loopback Streamable HTTP).")
          .addDropdown((dd) => {
            dd.addOption("stdio", "Stdio (command / docker run)");
            dd.addOption("http", "Streamable HTTP (/mcp)");
            dd.setValue(s.bloodMcpTransport || "stdio");
            dd.onChange(async (val) => {
              s.bloodMcpTransport = val;
              await this.plugin.persistStore();
              this.display();
            });
          })
          .addButton((btn) =>
            btn.setButtonText("Connect / Verify").onClick(async () => {
              btn.setDisabled(true);
              btn.setButtonText("Connecting…");
              try {
                const res = await this.plugin.browserManager.bloodBackend.connect();
                new Notice(`Blood Browser MCP connected (${res.tools.length} tool(s) discovered).`);
              } catch (err) {
                new Notice(`Blood MCP unavailable: ${err?.message || err}`);
              } finally {
                btn.setDisabled(false);
                btn.setButtonText("Connect / Verify");
              }
            })
          );

        if ((s.bloodMcpTransport || "stdio") === "stdio") {
          new Setting(containerEl)
            .setName("Blood MCP Command & Arguments")
            .setDesc("Example: command `docker`, args `run --rm -i --cap-drop ALL --read-only ghcr.io/context-dot-dev/blood-browser mcp`")
            .addText((text) =>
              text
                .setPlaceholder("blood-browser")
                .setValue(s.bloodMcpCommand || "blood-browser")
                .onChange(async (val) => {
                  s.bloodMcpCommand = val.trim();
                  await this.plugin.persistStore();
                })
            )
            .addText((text) =>
              text
                .setPlaceholder("mcp")
                .setValue(s.bloodMcpArgs || "mcp")
                .onChange(async (val) => {
                  s.bloodMcpArgs = val;
                  await this.plugin.persistStore();
                })
            );
        } else {
          new Setting(containerEl)
            .setName("Blood MCP HTTP Endpoint & Bearer Token")
            .setDesc("Loopback HTTP endpoint (`http://127.0.0.1:9222/mcp`) + optional bearer token (stored locally).")
            .addText((text) =>
              text
                .setPlaceholder("http://127.0.0.1:9222/mcp")
                .setValue(s.bloodMcpHttpUrl || "http://127.0.0.1:9222/mcp")
                .onChange(async (val) => {
                  s.bloodMcpHttpUrl = val.trim();
                  await this.plugin.persistStore();
                })
            )
            .addText((text) => {
              text.inputEl.type = "password";
              text
                .setPlaceholder("Optional token")
                .setValue(s.bloodMcpToken || "")
                .onChange(async (val) => {
                  s.bloodMcpToken = val;
                  await this.plugin.persistStore();
                });
            });
        }
      }

      new Setting(containerEl)
        .setName("Confirm Before State-Changing Browser Actions")
        .setDesc("Require explicit approval modal before click, type/fill, form submit, or script evaluation.")
        .addToggle((tg) =>
          tg.setValue(s.confirmConsequentialBrowserActions !== false).onChange(async (val) => {
            s.confirmConsequentialBrowserActions = val;
            await this.plugin.persistStore();
          })
        );

      new Setting(containerEl)
        .setName("Allow Private / Loopback Network Access in Browser")
        .setDesc("Keep OFF for security (SSRF protection blocks localhost, 127.0.0.1, LAN, and cloud metadata IPs).")
        .addToggle((tg) =>
          tg.setValue(Boolean(s.allowPrivateBrowserNetworks)).onChange(async (val) => {
            s.allowPrivateBrowserNetworks = val;
            await this.plugin.persistStore();
          })
        );

      new Setting(containerEl)
        .setName("Custom MCP Servers JSON")
        .setDesc("Optional array of local MCP stdio/HTTP servers (e.g. Python, Git, or external tools). Saved locally only.")
        .addTextArea((ta) => {
          ta.inputEl.rows = 4;
          ta.inputEl.style.width = "100%";
          ta.setValue(JSON.stringify(s.mcpServers || [], null, 2)).onChange(async (val) => {
            try {
              const parsed = JSON.parse(val || "[]");
              if (Array.isArray(parsed)) {
                s.mcpServers = parsed;
                await this.plugin.persistStore();
              }
            } catch {
              // wait until valid JSON
            }
          });
        })
        .addButton((btn) =>
          btn.setButtonText("Reconnect MCP").onClick(async () => {
            const res = await this.plugin.browserManager?.connectConfiguredMcpServers();
            const okCount = (res || []).filter((r) => r.ok).length;
            new Notice(`MCP sync complete (${okCount}/${(res || []).length} connected).`);
          })
        );
    }
  };
}

module.exports = { createSettingsTab };
