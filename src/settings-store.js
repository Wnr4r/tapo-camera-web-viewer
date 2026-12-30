const { readJsonFile, writeJsonFile } = require("./json-file");

class SettingsStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.settings = readJsonFile(filePath, {});
  }

  get(cameraId, key) {
    return this.settings[cameraId]?.[key];
  }

  set(cameraId, key, value) {
    this.settings[cameraId] = { ...this.settings[cameraId], [key]: value };
    writeJsonFile(this.filePath, this.settings);
  }
}

module.exports = {
  SettingsStore
};
