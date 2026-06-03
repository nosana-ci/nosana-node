FROM alpine:3.20

RUN apk add --no-cache bash docker-cli openssh podman procps shadow sudo

COPY sshd_config /etc/ssh/sshd_config
COPY nosana-keys /usr/local/bin/nosana-keys
COPY nosana-into-container /usr/local/bin/nosana-into-container
COPY nosana-attach /usr/local/bin/nosana-attach
COPY nosana-sync-users /usr/local/bin/nosana-sync-users
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
COPY sudoers-nosana-ssh /etc/sudoers.d/nosana-ssh

RUN chmod 755 /usr/local/bin/nosana-keys \
    /usr/local/bin/nosana-into-container \
    /usr/local/bin/nosana-attach \
    /usr/local/bin/nosana-sync-users \
    /usr/local/bin/entrypoint.sh \
  && chmod 440 /etc/sudoers.d/nosana-ssh \
  && (groupadd nosana-ssh 2>/dev/null || addgroup nosana-ssh 2>/dev/null || true) \
  && visudo -cf /etc/sudoers.d/nosana-ssh \
  && mkdir -p /nosana-ssh/keys /nosana-ssh/grants /nosana-ssh/host-keys /run/sshd

EXPOSE 22

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD nc -z 127.0.0.1 22 || exit 1

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
