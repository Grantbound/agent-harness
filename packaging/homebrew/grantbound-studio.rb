cask "grantbound-studio" do
  arch arm: "arm64", intel: "x64"

  version "1.1.1"
  sha256 arm:   "b23b9d300f37e6fe2d7ea9b98bb4cd51cd89e4531bf2aa7f1294130b60b960db",
         intel: "e751d9fd11da2e5f224897f7f48f068b7db9a7d1d4baa42db9125dbe3ad457dc"

  url "https://github.com/Grantbound/agent-harness/releases/download/v#{version}/grantbound-studio-macos-#{arch}.dmg"
  name "Grantbound Studio"
  desc "Deny-by-default capability-governed coding agent desktop studio"
  homepage "https://grantbound.com/download/"

  livecheck do
    url :url
    strategy :github_latest
  end

  app "Grantbound Studio.app"

  zap trash: [
    "~/Library/Application Support/Grantbound Studio",
    "~/Library/Preferences/dev.grantbound.studio.plist",
    "~/Library/Saved Application State/dev.grantbound.studio.savedState",
  ]
end
