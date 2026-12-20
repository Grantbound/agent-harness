cask "grantbound-studio" do
  arch arm: "arm64", intel: "x64"

  version "1.1.0"
  sha256 arm:   "31545be846667dc7d0a92d93ebe17c07fc8a9a79aaccd9e8f2e297689ce90fbd",
         intel: "4b2b149fbefb6f5e05d3843d5fcbdc0a720dd58a0c94dbbd12425838e1f3dbf9"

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
