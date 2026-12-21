class Grantbound < Formula
  desc "Deny-by-default capability-governed coding agent CLI and Studio"
  homepage "https://github.com/Grantbound/agent-harness"
  version "1.1.3"
  license "MIT"

  on_macos do
    if Hardware::CPU.arm?
      url "https://github.com/Grantbound/agent-harness/releases/download/v#{version}/grantbound-darwin-arm64.tar.gz"
      sha256 "341c663a4355cf2db84e5d87a3743d57419857785232afc3445eb9bc2c179420"
    else
      url "https://github.com/Grantbound/agent-harness/releases/download/v#{version}/grantbound-darwin-x64.tar.gz"
      sha256 "700af6fe2c2e35814a0db2e68681d8ca5a734ecbadd2aa21ff813a2924c4b1f6"
    end
  end

  on_linux do
    url "https://github.com/Grantbound/agent-harness/releases/download/v#{version}/grantbound-linux-x64.tar.gz"
    sha256 "64daada918f9d30d7600092d9ede1b78c5389e0f459e03b655372e3425047fce"
  end

  def install
    bin.install "grantbound"
    bin.install_symlink "grantbound" => "gb"
    (libexec/"gui").install Dir["gui/*"] if Dir.exist?("gui")
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/grantbound --version")
  end
end
