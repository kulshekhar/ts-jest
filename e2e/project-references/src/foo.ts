import type { Foo } from '@common/types'

import { bar } from '../bar/src/bar'

export const foo = (): Foo => ({ foo: bar().bar })
