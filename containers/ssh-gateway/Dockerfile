FROM alpine:3.20

RUN apk add --no-cache bash docker-cli openssh podman shadow

COPY sshd_config /etc/ssh/sshd_config
COPY nosana-keys /usr/local/bin/nosana-keys
COPY nosana-into-container /usr/local/bin/nosana-into-container
COPY nosana-sync-users /usr/local/bin/nosana-sync-users
COPY entrypoint.sh /usr/local/bin/entrypoint.sh

RUN chmod 755 /usr/local/bin/nosana-keys \
    /usr/local/bin/nosana-into-container \
    /usr/local/bin/nosana-sync-users \
    /usr/local/bin/entrypoint.sh \
  && mkdir -p /nosana-ssh/keys /run/sshd

EXPOSE 22

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
