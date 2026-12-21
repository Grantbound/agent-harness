class Grantbound < Formula
  desc "Deny-by-default capability-governed coding agent CLI and Studio"
  homepage "https://github.com/Grantbound/agent-harness"
  version "1.1.2"
  license "MIT"

  on_macos do
    if Hardware::CPU.arm?
      url "https://github.com/Grantbound/agent-harness/releases/download/v#{version}/grantbound-darwin-arm64.tar.gz"
      sha256 "ed74bf7af90ae8455de6e6ec249eec466219162974676c410644d3fa4ea3bf09"
    else
      url "https://github.com/Grantbound/agent-harness/releases/download/v#{version}/grantbound-darwin-x64.tar.gz"
      sha256 "c1fa1dcf22ade6b45ff0268e446aeec7ede1438f5f5cdd5daec5612133580719"
    end
  end

  on_linux do
    url "https://github.com/Grantbound/agent-harness/releases/download/v#{version}/grantbound-linux-x64.tar.gz"
    sha256 "747b0eb49903eb599303c5cafd211b589c4e5faa247dfc67bc0fa1fc16a3a166"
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
