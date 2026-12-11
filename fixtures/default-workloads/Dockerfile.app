ARG BASE
FROM ${BASE}
COPY server.js identity-blob.js /app/
ENTRYPOINT ["node", "/app/server.js"]
CMD []
