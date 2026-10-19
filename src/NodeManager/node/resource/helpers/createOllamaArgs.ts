import { ContainerCreateOptions } from 'dockerode';


export const createOllamaArgs = (
  volumeName: string,
  model: string,
  image: string,
): ContainerCreateOptions => ({
  AttachStdin: false,
  AttachStdout: true,
  AttachStderr: true,
  Tty: false,
  OpenStdin: false,
  StdinOnce: false,
  Cmd: ['Ollama', model],
  Image: image,
  HostConfig: {
    Mounts: [
      {
        Target: '/s3/temp',
        Source: volumeName,
        Type: 'volume',
      },
    ],
  },
});
