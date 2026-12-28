import type { EnvironmentDefinition } from '@luz/formats'
import type { ImageLoader, ImageSource } from './image-loader'

export interface Environment extends Pick<EnvironmentDefinition, 'projection' | 'fit' | 'intensity'> {
  irradiance: ImageSource
  radiance: ImageSource
  sky?: ImageSource
  rotation: number
}

export class EnvironmentLoader {
  constructor(private readonly images: ImageLoader) {}

  async load(definition: EnvironmentDefinition): Promise<Environment> {
    const { irradiance: irradiancePath, radiance: radiancePath, sky: skyPath, rotation = 0, ...settings } = definition
    const [irradiance, radiance, sky] = await Promise.all([
      this.images.loadSource(irradiancePath),
      this.images.loadSource(radiancePath),
      skyPath ? this.images.loadSource(skyPath) : Promise.resolve(undefined)
    ])

    return { ...settings, irradiance, radiance, sky, rotation }
  }
}
