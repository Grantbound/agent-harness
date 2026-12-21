cask "grantbound-studio" do
  arch arm: "arm64", intel: "x64"

  version "1.1.3"
  sha256 arm:   "a2e97502f495c09c957ae92ca490a32ed6db1327e1c4af944c54373995582305",
         intel: "1d370232f668a12b189a3d10997cbb3ef353f20d414940eb68637ef82a9df4e5"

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
