FROM node:20-alpine
# The Firestore emulator ships as a Java jar — firebase-tools spawns `java`,
# and v15's emulator rejects anything below Java 25.
RUN apk add --no-cache openjdk25-jre-headless \
 && npm install -g firebase-tools@15
WORKDIR /emu
COPY firebase.json .
EXPOSE 8087 44000
# v15 has no --host flag; the bind address comes from emulators.firestore.host.
CMD ["firebase", "emulators:start", "--only", "firestore"]
