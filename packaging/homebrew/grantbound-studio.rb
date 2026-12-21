cask "grantbound-studio" do
  arch arm: "arm64", intel: "x64"

  version "1.1.2"
  sha256 arm:   "269b716f8a085dd2baeb6a8d78e8125a01e773ed5f34fe70995af64dd20b7c91",
         intel: "f622173ab30d3ae00be0a03227bac3fc3e960be2e0d4559943cefe9f0cc3c2cb"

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
