cask "grantbound-studio" do
  arch arm: "arm64", intel: "x64"

  version "1.0.0"
  sha256 arm:   "33edc9ecafbb9c490981f02f9e0bf9737e8ea8b352f2135976f279d9c26ee044",
         intel: "fa23bc335169152606cd72ac1fb1a631186b99df0ba02fc62191941f2feeed55"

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
