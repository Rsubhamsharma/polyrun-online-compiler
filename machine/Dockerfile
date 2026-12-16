FROM debian:bookworm-slim
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      gcc g++ openjdk-17-jdk-headless python3 ca-certificates curl iproute2 bash \
      libicu72 libssl3 zlib1g \
    && rm -rf /var/lib/apt/lists/*
ENV DOTNET_ROOT=/usr/share/dotnet
ENV PATH=$PATH:/usr/share/dotnet
ENV DOTNET_EnableWriteXorExecute=0
ENV DOTNET_CLI_TELEMETRY_OPTOUT=1
ENV DOTNET_NOLOGO=1
RUN curl -sSL https://dot.net/v1/dotnet-install.sh -o /tmp/di.sh \
    && bash /tmp/di.sh --channel 8.0 --install-dir /usr/share/dotnet \
    && rm -f /tmp/di.sh \
    && /usr/share/dotnet/dotnet --version \
    && ls /usr/share/dotnet/sdk/*/Roslyn/bincore/csc.dll >/dev/null
RUN useradd -m -u 2000 runner
USER runner
WORKDIR /work
