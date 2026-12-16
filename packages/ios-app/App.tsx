import { requireNativeView } from 'expo'
import type { ViewProps } from 'react-native'

const MaisNative = requireNativeView<ViewProps>('MaisNative')

export default function App() {
  return <MaisNative style={{ flex: 1 }} />
}
